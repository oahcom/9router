// 出口错误 → 是否值得换出口。纯函数，无 I/O，便于单测。
// FreeTierError 即使上游以 HTTP 403 返回，也按出口 IP 级限流归入 rate429。
// 只有 abusive traffic 才归入 abuse403。

export function classifyRotateReason(status, bodyText) {
  if (status === 429 || /FreeTierError/i.test(bodyText || "")) return "rate429";
  // 5xx 是上游/边缘节点故障，按 transport 处理，不惩罚地址。
  if (status >= 500 && status <= 599) return "transport";
  if (status !== 403) return null;
  return /abusive traffic/i.test(bodyText || "") ? "abuse403" : null;
}
