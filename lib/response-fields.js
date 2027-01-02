/** Add structured fields to any JSON response exit and recompute its Content-Length. */
export function withResponseFields(res, fields) {
    const writeHead = res.writeHead.bind(res);
    const end = res.end.bind(res);
    let head;
    res.writeHead = (status, headers) => {
        head = { status, headers: { ...(headers ?? {}) } };
        return res;
    };
    res.end = (body) => {
        let out = body;
        if (typeof body === 'string') {
            try {
                const parsed = JSON.parse(body);
                if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed))
                    out = JSON.stringify({ ...parsed, ...fields });
            }
            catch { /* not JSON: unchanged */ }
        }
        if (head !== undefined) {
            if (out !== undefined && 'Content-Length' in head.headers)
                head.headers['Content-Length'] = Buffer.byteLength(out);
            writeHead(head.status, head.headers);
        }
        return end(out);
    };
}
