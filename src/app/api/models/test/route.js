import { NextResponse } from "next/server";
import { pingModelByKind } from "./ping";
import { getModelInfo } from "@/sse/services/model";
import { getModelType, PROVIDER_ID_TO_ALIAS } from "open-sse/config/providerModels.js";

// Model cards for dynamic/compatible providers do not send `kind`, so the probe
// used to fall back to LLM and hit chat/completions on models that speak a
// different protocol (System One decision models answer 400 there). Resolve the
// declared kind from the registry instead.
async function resolveKind(model) {
  try {
    const info = await getModelInfo(model);
    if (!info?.provider) return null;
    const alias = PROVIDER_ID_TO_ALIAS[info.provider] || info.provider;
    return getModelType(alias, info.model) || getModelType(info.provider, info.model) || null;
  } catch {
    return null;
  }
}

// POST /api/models/test - Ping a single model via internal completions or embeddings
export async function POST(request) {
  try {
    const { model, kind } = await request.json();
    if (!model) return NextResponse.json({ error: "Model required" }, { status: 400 });
    const resolvedKind = kind || (await resolveKind(model)) || "llm";
    const result = await pingModelByKind(model, resolvedKind);
    return NextResponse.json(result);
  } catch (err) {
    return NextResponse.json({ ok: false, error: err.message }, { status: 500 });
  }
}
