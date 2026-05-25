/**
 * Doc indexer — bridges local cache and QMD store.
 *
 * Indexes downloaded markdown pages into a QMD SQLite database
 * so they can be searched via FTS and (optionally) vector/hybrid search.
 *
 * Search modes:
 *   fts    — BM25 full-text search (fast, keyword-based, always available)
 *   vector — Semantic vector search via QMD embeddings (requires indexed embeddings)
 *   hybrid — BM25 + vector + query expansion + RRF + reranking (most powerful, requires LLM)
 *   auto   — Smart routing: picks the best mode based on query characteristics
 */

import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import {
  createStore,
  extractSnippet,
  type EmbedProgress,
  type EmbedResult,
  type HybridQueryResult,
  type InternalStore,
  type QMDStore,
} from "@tobilu/qmd";
import { normalizeDocPath, type LocalCache } from "./local-cache.js";

export interface IndexedPage {
  pageUid: string;
  title: string;
  path: string;
}

export interface CollectionEmbeddingStats {
  totalDocuments: number;
  embeddedDocuments: number;
  documentsMissingEmbeddings: number;
  hasVectorIndex: boolean;
}

export interface EmbedDocsOptions {
  collection?: string;
  onProgress?: (info: EmbedProgress) => void;
}

/** Search mode for docs queries */
export type SearchMode = "fts" | "vector" | "hybrid" | "auto";

export interface SearchOptions {
  library?: string; // canonical slug
  version?: string;
  maxResults?: number;
  mode?: SearchMode;
}

export interface DocSearchResult {
  pageUid: string;
  title: string;
  path: string;
  docPath: string;
  contentMd: string;
  score: number;
  snippet: string;
  library: string; // canonical slug
  version: string;
  searchMode: SearchMode; // which mode was actually used
  lineStart: number | null;
  lineEnd: number | null;
  url?: string;
}

/**
 * Pick the highest version from a list.
 * Prefers "latest" > semver-like (highest numeric) > most recently added (last).
 * Handles non-semver versions like "12.x", "stable", "v2.0" gracefully.
 */
export function pickHighestVersion(versions: string[]): string | undefined {
  if (versions.length === 0) return undefined;
  if (versions.length === 1) return versions[0];
  if (versions.includes("latest")) return "latest";

  // Extract numeric parts for comparison, fall back to last in list
  const scored = versions.map((v, index) => {
    const nums = v.replace(/^v/i, "").split(/[.\-]/).map(Number).filter(n => !isNaN(n));
    // Score: major * 1e6 + minor * 1e3 + patch, or -1 if no numbers found
    const score = nums.length > 0
      ? (nums[0] ?? 0) * 1e6 + (nums[1] ?? 0) * 1e3 + (nums[2] ?? 0)
      : -1;
    return { version: v, score, index };
  });

  // If any versions have numeric scores, pick the highest
  const numeric = scored.filter(s => s.score >= 0);
  if (numeric.length > 0) {
    return numeric.sort((a, b) => b.score - a.score)[0].version;
  }

  // No numeric versions — return last (most recently installed)
  return versions[versions.length - 1];
}

/**
 * Classify a query to pick the best search mode.
 *
 * Heuristics:
 *   - Exact symbols, config keys, error messages, code patterns → FTS (precise lexical match)
 *   - Conceptual/how-to/fuzzy questions → vector (semantic similarity)
 *   - Broad multi-aspect queries → hybrid (combines both + reranking)
 *   - Default → FTS (cheapest, always available)
 */
export function classifyQuery(query: string): SearchMode {
  const q = query.trim();

  // Very short queries (1-2 tokens) are best served by FTS
  if (q.split(/\s+/).length <= 2 && !q.includes("?")) {
    return "fts";
  }

  // Code patterns: camelCase, snake_case, dot.notation, backticks, error codes
  const codePatterns = [
    /[a-z][A-Z]/,                           // camelCase
    /[a-z]_[a-z]/,                           // snake_case
    /\w+\.\w+\.\w+/,                         // dot.notation (config keys)
    /`[^`]+`/,                               // backticked code
    /^[A-Z_]{3,}$/,                          // ALL_CAPS constant
    /\berr(or)?[:\s]+/i,                     // error messages
    /\d+\.\d+\.\d+/,                         // version numbers
    /[{}()\[\]<>]/,                           // brackets/braces
    /^(get|set|use|create|delete|update)\w+/i, // API method names
    /\w+::\w+/,                              // namespace::method
    /\w+\/\w+/,                              // path-like
  ];

  if (codePatterns.some(p => p.test(q))) {
    return "fts";
  }

  // Conceptual/how-to patterns → vector search
  const conceptualPatterns = [
    /^(how|what|why|when|where|can|should|is it|does)\b/i,
    /\b(best practice|pattern|approach|strategy|concept|overview|guide)\b/i,
    /\b(difference between|compare|vs\.?|versus)\b/i,
    /\b(explain|understand|learn|tutorial)\b/i,
  ];

  if (conceptualPatterns.some(p => p.test(q))) {
    // Long conceptual queries benefit from hybrid
    if (q.split(/\s+/).length >= 6) {
      return "hybrid";
    }
    return "vector";
  }

  // Multi-aspect queries (long, multiple topics) → hybrid
  if (q.split(/\s+/).length >= 8) {
    return "hybrid";
  }

  // Default: FTS is cheapest and always works
  return "fts";
}

export class DocIndexer {
  private storePromise: Promise<QMDStore>;
  private cache: LocalCache;
  private dbPath: string;

  constructor(dbPath: string, cache: LocalCache) {
    this.dbPath = dbPath;
    this.storePromise = createStore({
      dbPath,
      config: { collections: {} },
    });
    this.cache = cache;
  }

  /** Close the underlying QMD store */
  async close(): Promise<void> {
    const store = await this.storePromise;
    await store.close();
  }

  /** Get the QMD store (for advanced operations) */
  async getStore(): Promise<InternalStore> {
    return (await this.storePromise).internal;
  }

  /**
   * Build a QMD collection name from canonical library coordinates.
   * Uses double-underscore separator because QMD splits on "/" internally.
   */
  static collectionName(slug: string, version: string): string {
    return `${slug}__${version}`;
  }

  /**
   * Parse a QMD collection name back to library coordinates.
   */
  static parseCollectionName(collectionName: string): { slug: string; version: string } | null {
    const idx = collectionName.lastIndexOf("__");
    if (idx <= 0 || idx === collectionName.length - 2) return null;
    return { slug: collectionName.slice(0, idx), version: collectionName.slice(idx + 2) };
  }

  /**
   * Index all pages for a library version from the local cache.
   */
  async indexLibraryVersion(
    slug: string,
    version: string,
  ): Promise<number> {
    const store = await this.getStore();
    const collectionName = DocIndexer.collectionName(slug, version);
    const pageIndex = this.cache.loadPageIndex(slug, version);
    const pageByUid = new Map(pageIndex.map(page => [page.page_uid, page]));
    const pageUids = pageIndex.length > 0 ? pageIndex.map(page => page.page_uid) : this.cache.listPageUids(slug, version);
    const desiredPaths = new Set<string>();

    let indexed = 0;
    for (const pageUid of pageUids) {
      const content = this.cache.readPage(slug, version, pageUid);
      if (!content) continue;

      const page = pageByUid.get(pageUid) ?? null;
      const docPath = page ? normalizeDocPath(page.path) : `${pageUid}.md`;
      desiredPaths.add(docPath);
      const title = page?.title ?? extractTitle(content, pageUid);
      const hash = await hashContent(content);
      const now = new Date().toISOString();
      const legacyPath = `${pageUid}.md`;

      // Check if already indexed with same hash
      const existing = store.findActiveDocument(collectionName, docPath);
      const legacyExisting = docPath === legacyPath
        ? existing
        : store.findActiveDocument(collectionName, legacyPath);

      if (existing && existing.hash === hash) {
        if (existing.title !== title) {
          store.updateDocumentTitle(existing.id, title, now);
        }
        continue;
      }
      if (!existing && legacyExisting && legacyExisting.hash === hash) {
        store.insertDocument(collectionName, docPath, title, legacyExisting.hash, now, now);
        if (legacyPath !== docPath) {
          store.deactivateDocument(collectionName, legacyPath);
        }
        indexed++;
        continue;
      }

      // Insert or update
      store.insertContent(hash, content, now);
      if (existing) {
        store.updateDocument(existing.id, title, hash, now);
      } else {
        store.insertDocument(
          collectionName,
          docPath,
          title,
          hash,
          now,
          now,
        );
        if (legacyExisting && legacyPath !== docPath) {
          store.deactivateDocument(collectionName, legacyPath);
        }
      }
      indexed++;
    }

    for (const activePath of store.getActiveDocumentPaths(collectionName)) {
      if (!desiredPaths.has(activePath)) {
        store.deactivateDocument(collectionName, activePath);
      }
    }

    return indexed;
  }

  /**
   * Index a single page for a library version.
   */
  async indexPage(
    slug: string,
    version: string,
    pageUid: string,
    content: string,
  ): Promise<void> {
    const store = await this.getStore();
    const collName = DocIndexer.collectionName(slug, version);
    const page = this.cache.findPageByUid(slug, version, pageUid);
    const docPath = page ? normalizeDocPath(page.path) : `${pageUid}.md`;
    const title = page?.title ?? extractTitle(content, pageUid);
    const hash = await hashContent(content);
    const now = new Date().toISOString();
    const legacyPath = `${pageUid}.md`;

    const existing = store.findActiveDocument(collName, docPath);
    const legacyExisting = docPath === legacyPath
      ? existing
      : store.findActiveDocument(collName, legacyPath);
    if (existing && existing.hash === hash) {
      if (existing.title !== title) {
        store.updateDocumentTitle(existing.id, title, now);
      }
      return;
    }
    if (!existing && legacyExisting && legacyExisting.hash === hash) {
      store.insertDocument(collName, docPath, title, legacyExisting.hash, now, now);
      if (legacyPath !== docPath) {
        store.deactivateDocument(collName, legacyPath);
      }
      return;
    }

    store.insertContent(hash, content, now);
    if (existing) {
      store.updateDocument(existing.id, title, hash, now);
    } else {
      store.insertDocument(
        collName,
        docPath,
        title,
        hash,
        now,
        now,
      );
      if (legacyExisting && legacyPath !== docPath) {
        store.deactivateDocument(collName, legacyPath);
      }
    }
  }

  /** Generate vector embeddings for documents that need them */
  async embed(options: EmbedDocsOptions = {}): Promise<Pick<EmbedResult, "docsProcessed" | "chunksEmbedded" | "errors">> {
    const store = await this.storePromise;
    const result = await store.embed({
      ...(options.collection ? { collection: options.collection } : {}),
      ...(options.onProgress ? { onProgress: options.onProgress } : {}),
    });
    return {
      docsProcessed: result.docsProcessed,
      chunksEmbedded: result.chunksEmbedded,
      errors: result.errors,
    };
  }

  async getCollectionEmbeddingStats(slug: string, version: string): Promise<CollectionEmbeddingStats> {
    const db = new DatabaseSync(this.dbPath, { readOnly: true });
    try {
      const collectionName = DocIndexer.collectionName(slug, version);
      const totalDocuments = (
        db.prepare(`
          SELECT COUNT(DISTINCT hash) as total_documents
          FROM documents
          WHERE active = 1 AND collection = ?
        `).get(collectionName) as { total_documents: number }
      ).total_documents ?? 0;
      const hasContentVectors = Boolean(
        db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'content_vectors'`).get(),
      );
      const hasVectorIndex = Boolean(
        db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'vectors_vec'`).get(),
      );

      if (!hasContentVectors || totalDocuments === 0) {
        return {
          totalDocuments,
          embeddedDocuments: 0,
          documentsMissingEmbeddings: totalDocuments,
          hasVectorIndex,
        };
      }

      const vectorColumns = db.prepare(`PRAGMA table_info(content_vectors)`).all() as Array<{ name: string }>;
      const vectorColumnNames = new Set(vectorColumns.map(column => column.name));
      const supportsFingerprints = vectorColumnNames.has("embed_fingerprint");
      const supportsTotalChunks = vectorColumnNames.has("total_chunks");
      const completeVectorSubquery = supportsFingerprints
        ? `
          SELECT hash
          FROM content_vectors
          WHERE embed_fingerprint IS NOT NULL AND embed_fingerprint <> ''
          GROUP BY hash, embed_fingerprint
          HAVING COUNT(*) >= ${supportsTotalChunks ? "MAX(total_chunks)" : "1"}
        `
        : `
          SELECT hash
          FROM content_vectors
          WHERE seq = 0
          GROUP BY hash
        `;
      const counts = db.prepare(`
        SELECT
          COUNT(DISTINCT CASE WHEN v.hash IS NOT NULL THEN d.hash END) as embedded_documents,
          COUNT(DISTINCT CASE WHEN v.hash IS NULL THEN d.hash END) as missing_documents
        FROM documents d
        LEFT JOIN (${completeVectorSubquery}) v ON d.hash = v.hash
        WHERE d.active = 1 AND d.collection = ?
      `).get(collectionName) as {
        embedded_documents: number;
        missing_documents: number;
      };

      return {
        totalDocuments,
        embeddedDocuments: counts.embedded_documents ?? 0,
        documentsMissingEmbeddings: counts.missing_documents ?? 0,
        hasVectorIndex,
      };
    } finally {
      db.close();
    }
  }

  /**
   * Remove all indexed documents for a library version.
   */
  async removeLibraryVersion(slug: string, version: string): Promise<void> {
    const store = await this.getStore();
    const collectionName = DocIndexer.collectionName(slug, version);
    const paths = store.getActiveDocumentPaths(collectionName);
    for (const p of paths) {
      store.deactivateDocument(collectionName, p);
    }
  }

  /** Resolve collection names matching a library slug from installed state */
  private resolveCollections(options: SearchOptions): string[] {
    if (options.library && options.version) {
      return [DocIndexer.collectionName(options.library, options.version)];
    }
    if (options.library) {
      const versions = this.cache.listInstalled()
        .filter(lib => lib.slug === options.library)
        .map(lib => lib.version);
      const best = pickHighestVersion(versions);
      if (best) return [DocIndexer.collectionName(options.library, best)];
      return [];
    }
    return [];
  }

  /**
   * Unified search dispatcher. Routes to the appropriate search backend
   * based on the mode (or auto-selects).
   */
  async search(query: string, options: SearchOptions = {}): Promise<DocSearchResult[]> {
    if (options.version && !options.library) {
      console.warn(
        `[contextqmd] version filter "${options.version}" specified without library — ` +
        `version will be applied as a post-query filter`,
      );
    }

    const requestedMode = options.mode ?? "auto";
    const effectiveMode = requestedMode === "auto" ? classifyQuery(query) : requestedMode;

    if (!options.library && requestedMode === "auto") {
      return this.searchFTS(query, options);
    }

    if (effectiveMode === "vector") {
      const results = await this.searchVector(query, options);
      if (results.length > 0 || requestedMode !== "auto") return results;
      return (await this.searchFTS(query, options)).map(r => ({ ...r, searchMode: "fts" as SearchMode }));
    }

    if (effectiveMode === "hybrid") {
      const results = await this.searchHybrid(query, options);
      if (results.length > 0 || requestedMode !== "auto") return results;
      return (await this.searchFTS(query, options)).map(r => ({ ...r, searchMode: "fts" as SearchMode }));
    }

    return this.searchFTS(query, options);
  }

  /**
   * Search across installed docs using FTS (BM25).
   */
  async searchFTS(query: string, options: SearchOptions = {}): Promise<DocSearchResult[]> {
    const store = await this.getStore();
    const limit = options.maxResults ?? 10;
    const collections = this.resolveCollections(options);
    const collectionFilter = collections.length === 1 ? collections[0] : undefined;

    const results = store.searchFTS(query, limit * 2, collectionFilter);
    return this.mapAnyResults(results, query, options, "fts").slice(0, limit);
  }

  /**
   * Search using QMD vector search (semantic similarity).
   * Returns empty array if no embeddings are indexed.
   */
  async searchVector(query: string, options: SearchOptions = {}): Promise<DocSearchResult[]> {
    const store = await this.storePromise;
    const limit = options.maxResults ?? 10;
    const collections = this.resolveCollections(options);
    const collectionFilter = collections.length === 1 ? collections[0] : undefined;

    try {
      const results = await withTimeout(
        store.searchVector(query, {
          collection: collectionFilter,
          limit: limit * 2,
        }),
        30_000,
      );
      return this.mapAnyResults(results, query, options, "vector").slice(0, limit);
    } catch (error) {
      console.warn(`[contextqmd] vector search failed: ${(error as Error).message}`);
      return [];
    }
  }

  /**
   * Search using QMD hybrid query (BM25 + vector + expansion + reranking).
   * Falls back gracefully if LLM/embeddings are not available.
   */
  async searchHybrid(query: string, options: SearchOptions = {}): Promise<DocSearchResult[]> {
    const store = await this.storePromise;
    const limit = options.maxResults ?? 10;
    const collections = this.resolveCollections(options);

    try {
      const results = await withTimeout(
        store.search({
          queries: [
            { type: "lex", query },
            { type: "vec", query },
          ],
          ...(collections.length === 1
            ? { collection: collections[0] }
            : collections.length > 1
              ? { collections }
              : {}),
          limit,
          rerank: false,
        }),
        30_000,
      );
      return this.mapAnyResults<HybridQueryResult>(results, query, options, "hybrid",
        (r) => this.extractSnippetInfo(r.body ?? "", query, r.bestChunkPos),
      ).slice(0, limit);
    } catch (error) {
      console.warn(`[contextqmd] hybrid search failed: ${(error as Error).message}`);
      return [];
    }
  }

  /**
   * Shared mapper: convert any QMD result type to DocSearchResult[].
   */
  private mapAnyResults<T extends { displayPath: string; title: string; score: number; body?: string }>(
    results: T[],
    query: string,
    options: SearchOptions,
    mode: SearchMode,
    snippetFn: (r: T) => SearchSnippet = (r) => this.extractSnippetInfo(r.body ?? "", query, (r as { chunkPos?: number }).chunkPos),
  ): DocSearchResult[] {
    return results
      .map(r => {
        const collName = (r as { collectionName?: string }).collectionName
          ?? r.displayPath.split("/")[0];
        const parsed = DocIndexer.parseCollectionName(collName);
        const library = parsed ? parsed.slug : collName;

        let docPath = r.displayPath;
        if (docPath.startsWith(collName + "/")) {
          docPath = docPath.slice(collName.length + 1);
        }
        docPath = normalizeDocPath(docPath);
        const page = parsed ? this.cache.findPageByPath(parsed.slug, parsed.version, docPath) : null;
        const pageUid = page?.page_uid ?? docPath.replace(/\.md$/, "");
        const contentMd = parsed ? (this.cache.readPage(parsed.slug, parsed.version, pageUid) ?? r.body ?? "") : (r.body ?? "");
        const snippet = snippetFn(r);

        return {
          pageUid,
          title: page?.title ?? r.title,
          path: r.displayPath,
          docPath,
          contentMd,
          score: r.score,
          snippet: snippet.snippet,
          library,
          searchMode: mode,
          _version: parsed?.version,
          lineStart: snippet.lineStart,
          lineEnd: snippet.lineEnd,
          url: page?.url,
        };
      })
      .filter(r => {
        if (options.library && r.library !== options.library) return false;
        if (options.version && r._version !== options.version) return false;
        return true;
      })
      .map(({ _version, ...rest }) => ({ ...rest, version: _version ?? "unknown" }));
  }

  private extractSnippetInfo(body: string, query: string, chunkPos?: number): SearchSnippet {
    if (!body.trim()) {
      return { snippet: "", lineStart: null, lineEnd: null };
    }

    const { snippet, line, snippetLines } = extractSnippet(body, query, 500, chunkPos);
    if (!line || line < 1) {
      return { snippet, lineStart: null, lineEnd: null };
    }

    return {
      snippet,
      lineStart: line,
      lineEnd: line + Math.max(snippetLines - 1, 0),
    };
  }
}

type SearchSnippet = {
  snippet: string;
  lineStart: number | null;
  lineEnd: number | null;
};

async function hashContent(content: string): Promise<string> {
  return createHash("sha256").update(content).digest("hex");
}

/** Race a promise against a timeout. Rejects with an error if timeout fires first. */
function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timed out after ${ms}ms`)), ms);
    promise.then(
      (val) => { clearTimeout(timer); resolve(val); },
      (err) => { clearTimeout(timer); reject(err); },
    );
  });
}

/** Extract title from markdown content (first # heading or filename) */
function extractTitle(content: string, fallback: string): string {
  const match = content.match(/^#\s+(.+)$/m);
  return match ? match[1].trim() : fallback;
}
