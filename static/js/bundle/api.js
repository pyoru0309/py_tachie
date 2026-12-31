// まとめ動画の API 呼び出し。失敗は { code, message } を持つ Error にそろえる。
export async function api(path, { method = "GET", body } = {}) {
  let res;
  try {
    res = await fetch(path, {
      method,
      headers: body === undefined ? undefined : { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch (cause) {
    throw Object.assign(new Error("アプリのサーバに接続できません"), { code: "NETWORK", cause });
  }
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    const detail = data?.detail;
    throw Object.assign(new Error(detail?.message || (typeof detail === "string" ? detail : `エラー ${res.status}`)), {
      code: detail?.code || `HTTP_${res.status}`,
    });
  }
  return data;
}

export const bundleUrl = (id, tail = "") => `/api/bundles/${encodeURIComponent(id)}${tail}`;
