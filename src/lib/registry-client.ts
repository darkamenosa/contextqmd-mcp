import type {
  ApiResponse,
  Library,
  LibrarySearchResult,
  Version,
  Manifest,
  PageRecord,
  RegistryCapabilities,
  ResolveRequest,
  ResolveResponse,
} from "./types.js";

const PAGE_INDEX_PER_PAGE = 100;
const MAX_PAGE_INDEX_FETCHES = 10_000;

export class RegistryClient {
  private registryUrl: string;
  private baseUrl: string;
  private token?: string;

  constructor(registryUrl: string, token?: string) {
    this.registryUrl = registryUrl.replace(/\/$/, "");
    this.baseUrl = this.registryUrl + "/api/v1";
    this.token = token;
  }

  async health(): Promise<ApiResponse<{ status: string; version: string }>> {
    return this.get("health");
  }

  async capabilities(): Promise<ApiResponse<RegistryCapabilities>> {
    return this.get("capabilities");
  }

  async searchLibraries(
    query: string,
    cursor?: string,
  ): Promise<ApiResponse<LibrarySearchResult[]>> {
    const params = new URLSearchParams({ query });
    if (cursor) params.set("cursor", cursor);
    return this.get(`libraries?${params}`);
  }

  async getLibrary(
    slug: string,
  ): Promise<ApiResponse<Library>> {
    return this.get(`libraries/${slug}`);
  }

  async getVersions(
    slug: string,
    cursor?: string,
  ): Promise<ApiResponse<Version[]>> {
    const params = cursor ? `?cursor=${cursor}` : "";
    return this.get(`libraries/${slug}/versions${params}`);
  }

  async getManifest(
    slug: string,
    version: string,
  ): Promise<ApiResponse<Manifest>> {
    return this.get(`libraries/${slug}/versions/${version}/manifest`);
  }

  async getPageIndex(
    slug: string,
    version: string,
    cursor?: string,
    perPage = PAGE_INDEX_PER_PAGE,
  ): Promise<ApiResponse<PageRecord[]>> {
    const params = new URLSearchParams();
    if (cursor) params.set("cursor", cursor);
    params.set("per_page", String(perPage));
    return this.get(`libraries/${slug}/versions/${version}/page-index?${params}`);
  }

  async getAllPageIndex(
    slug: string,
    version: string,
  ): Promise<PageRecord[]> {
    const allPages: PageRecord[] = [];
    const seenCursors = new Set<string>();
    let cursor: string | undefined;

    for (let iterations = 0; iterations < MAX_PAGE_INDEX_FETCHES; iterations++) {
      const response = await this.getPageIndex(slug, version, cursor, PAGE_INDEX_PER_PAGE);
      allPages.push(...response.data);

      const nextCursor = response.meta.cursor ?? undefined;
      if (!nextCursor) {
        return allPages;
      }

      if (seenCursors.has(nextCursor)) {
        throw new Error(`Registry page-index pagination repeated cursor for ${slug}@${version}`);
      }

      seenCursors.add(nextCursor);
      cursor = nextCursor;
    }

    throw new Error(`Registry page-index pagination exceeded ${MAX_PAGE_INDEX_FETCHES} requests for ${slug}@${version}`);
  }

  async getPageContent(
    slug: string,
    version: string,
    pageUid: string,
  ): Promise<
    ApiResponse<{
      page_uid: string;
      path: string;
      title: string;
      url: string;
      content_md: string;
    }>
  > {
    return this.get(`libraries/${slug}/versions/${version}/pages/${pageUid}`);
  }

  async resolve(
    request: ResolveRequest,
  ): Promise<ApiResponse<ResolveResponse>> {
    return this.post("resolve", request);
  }

  async downloadBundle(bundleUrl: string): Promise<Buffer> {
    const res = await fetch(this.resolveUrl(bundleUrl), {
      headers: this.authHeaders(),
    });
    if (!res.ok) {
      throw new Error(`Registry error ${res.status}: ${await res.text()}`);
    }

    return Buffer.from(await res.arrayBuffer());
  }

  private async get<T>(path: string): Promise<T> {
    const res = await fetch(this.resolveUrl(path), {
      headers: this.headers(),
    });
    if (!res.ok) {
      throw new Error(`Registry error ${res.status}: ${await res.text()}`);
    }
    return res.json() as Promise<T>;
  }

  private async post<T>(path: string, body: unknown): Promise<T> {
    const res = await fetch(this.resolveUrl(path), {
      method: "POST",
      headers: { ...this.headers(), "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      throw new Error(`Registry error ${res.status}: ${await res.text()}`);
    }
    return res.json() as Promise<T>;
  }

  private resolveUrl(pathOrUrl: string): string {
    if (/^https?:\/\//.test(pathOrUrl)) {
      return pathOrUrl;
    }

    if (pathOrUrl.startsWith("/")) {
      return new URL(pathOrUrl, `${this.registryUrl}/`).toString();
    }

    return `${this.baseUrl}/${pathOrUrl.replace(/^\/+/, "")}`;
  }

  private headers(): Record<string, string> {
    const h: Record<string, string> = { Accept: "application/json" };
    if (this.token) h["Authorization"] = `Token ${this.token}`;
    return h;
  }

  private authHeaders(): Record<string, string> {
    return this.token ? { Authorization: `Token ${this.token}` } : {};
  }
}
