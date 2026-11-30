import { describe, expect, it } from "vitest";
import { classifyRotateReason } from "../../open-sse/utils/egressClassify.js";

describe("classifyRotateReason", () => {
  it("所有 429（包括 Free usage limit reached）都按出口 IP 限流换线", () => {
    expect(classifyRotateReason(429, "")).toBe("rate429");
    expect(classifyRotateReason(429, "Rate limit exceeded")).toBe("rate429");
    expect(classifyRotateReason(429, undefined)).toBe("rate429");
    expect(classifyRotateReason(429, '{"type":"FreeUsageLimitError","message":"Free usage limit reached."}')).toBe("rate429");
  });

  it("403 abusive traffic 属于出口信誉问题", () => {
    expect(classifyRotateReason(403, '{"error":"We detected abusive traffic from this IP"}'))
      .toBe("abuse403");
    expect(classifyRotateReason(403, "ABUSIVE TRAFFIC blocked")).toBe("abuse403");
  });

  it("FreeTierError 即使通过 HTTP 403 返回，也按 rate429 出口限流处理", () => {
    expect(classifyRotateReason(403, '{"error":{"type":"FreeTierError"}}')).toBe("rate429");
    expect(classifyRotateReason(403, "FreeTierError")).toBe("rate429");
    expect(classifyRotateReason(403, "")).toBe(null);
    expect(classifyRotateReason(403, undefined)).toBe(null);
  });

  it("5xx 换线，但按 transport 处理（不标脏地址）", () => {
    for (const s of [500, 502, 503, 504, 599]) {
      expect(classifyRotateReason(s, "")).toBe("transport");
    }
  });

  it("其余状态码与出口无关", () => {
    for (const s of [200, 400, 401, 402, 404]) {
      expect(classifyRotateReason(s, "abusive traffic")).toBe(null);
    }
  });

  it("只认 abusive traffic 短语，不认单个词", () => {
    expect(classifyRotateReason(403, "abusive")).toBe(null);
    expect(classifyRotateReason(403, "traffic")).toBe(null);
  });
});
