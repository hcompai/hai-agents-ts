export function join(base: string, ...segments: string[]): string {
    if (!base) {
        return "";
    }

    if (segments.length === 0) {
        return base;
    }

    if (base.includes("://")) {
        let url: URL;
        try {
            url = new URL(base);
        } catch {
            return joinPath(base, ...segments);
        }

        // Fern assigns the whole segment to url.pathname, which percent-encodes a query or
        // fragment ("?" becomes "%3F"); split them off the last segment and set them apart.
        const { path: lastPath, query, hash } = splitQueryAndHash(segments[segments.length - 1] ?? "");
        const pathSegments = [...segments.slice(0, -1), lastPath];
        const shouldPreserveTrailingSlash = lastPath.endsWith("/");

        for (const segment of pathSegments) {
            const cleanSegment = trimSlashes(segment);
            if (cleanSegment) {
                url.pathname = joinPathSegments(url.pathname, cleanSegment);
            }
        }

        if (shouldPreserveTrailingSlash && !url.pathname.endsWith("/")) {
            url.pathname += "/";
        }
        if (query) {
            url.search = query;
        }
        if (hash) {
            url.hash = hash;
        }

        return url.toString();
    }

    return joinPath(base, ...segments);
}

function splitQueryAndHash(segment: string): { path: string; query: string; hash: string } {
    const hashStart = segment.indexOf("#");
    const hash = hashStart === -1 ? "" : segment.slice(hashStart);
    const beforeHash = hashStart === -1 ? segment : segment.slice(0, hashStart);
    const queryStart = beforeHash.indexOf("?");
    if (queryStart === -1) {
        return { path: beforeHash, query: "", hash };
    }
    return { path: beforeHash.slice(0, queryStart), query: beforeHash.slice(queryStart), hash };
}

function joinPath(base: string, ...segments: string[]): string {
    if (segments.length === 0) {
        return base;
    }

    let result = base;

    const lastSegment = segments[segments.length - 1];
    const shouldPreserveTrailingSlash = lastSegment?.endsWith("/");

    for (const segment of segments) {
        const cleanSegment = trimSlashes(segment);
        if (cleanSegment) {
            result = joinPathSegments(result, cleanSegment);
        }
    }

    if (shouldPreserveTrailingSlash && !result.endsWith("/")) {
        result += "/";
    }

    return result;
}

function joinPathSegments(left: string, right: string): string {
    if (left.endsWith("/")) {
        return left + right;
    }
    return `${left}/${right}`;
}

function trimSlashes(str: string): string {
    if (!str) return str;

    let start = 0;
    let end = str.length;

    if (str.startsWith("/")) start = 1;
    if (str.endsWith("/")) end = str.length - 1;

    return start === 0 && end === str.length ? str : str.slice(start, end);
}
