import express from "express";
import path from "path";
import { fileURLToPath } from "url";
import fs from "fs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const AI_MODELS = {
  gemini: [
    { id: "gemini-1.5-flash",  name: "Gemini 1.5 Flash",  inputCost: 0.075, outputCost: 0.30,  note: "Cheapest" },
    { id: "gemini-2.0-flash",  name: "Gemini 2.0 Flash",  inputCost: 0.10,  outputCost: 0.40,  note: "Latest" },
    { id: "gemini-1.5-pro",    name: "Gemini 1.5 Pro",    inputCost: 3.50,  outputCost: 10.50, note: "Most capable" },
  ],
  openai: [
    { id: "gpt-4o-mini", name: "GPT-4o Mini", inputCost: 0.15,  outputCost: 0.60,  note: "Cheapest" },
    { id: "gpt-4o",      name: "GPT-4o",      inputCost: 2.50,  outputCost: 10.00, note: "High capability" },
  ],
  anthropic: [
    { id: "claude-haiku-4-5-20251001", name: "Claude Haiku 4.5",  inputCost: 0.80,  outputCost: 4.00,  note: "Cheapest" },
    { id: "claude-sonnet-4-6",         name: "Claude Sonnet 4.6", inputCost: 3.00,  outputCost: 15.00, note: "Balanced" },
    { id: "claude-opus-4-7",           name: "Claude Opus 4.7",   inputCost: 15.00, outputCost: 75.00, note: "Most capable" },
  ],
} as const;

type Provider = keyof typeof AI_MODELS;

interface AiConfig {
  provider: Provider;
  model: string;
  apiKey: string;
}

interface AnalysisResult {
  name: string;
  status: "safe" | "system" | "suspicious" | "unknown";
  category: string;
  description: string;
  removable: boolean;
  recommendation: string;
}

function loadConfig(): AiConfig | null {
  if (process.env.ANTHROPIC_API_KEY) {
    return { provider: "anthropic", model: "claude-haiku-4-5-20251001", apiKey: process.env.ANTHROPIC_API_KEY };
  }
  if (process.env.OPENAI_API_KEY) {
    return { provider: "openai", model: "gpt-4o-mini", apiKey: process.env.OPENAI_API_KEY };
  }
  if (process.env.GEMINI_API_KEY) {
    return { provider: "gemini", model: "gemini-1.5-flash", apiKey: process.env.GEMINI_API_KEY };
  }
  // On Vercel, filesystem is ephemeral — env vars are the only persistent config
  const configPath = path.join(process.cwd(), "ai-config.json");
  try {
    if (fs.existsSync(configPath)) {
      return JSON.parse(fs.readFileSync(configPath, "utf-8")) as AiConfig;
    }
  } catch {}
  return null;
}

let aiConfig: AiConfig | null = loadConfig();

const SYSTEM_PROMPT = `You are a Windows system security and cleanup expert. Analyze Windows process names and classify each one.
Respond ONLY with valid JSON in this exact shape, no markdown, no extra text:
{"results":[{"name":"<process>","status":"safe|system|suspicious|unknown","category":"<category>","description":"<one sentence about what this process is>","removable":true|false,"recommendation":"<concise action advice>"}]}
Categories: System, Browser, Gaming, Utility, Security, Development, Media, Network, User, Unknown.
removable: true if the process is a leftover from uninstalled software, an unnecessary startup item, bloatware, or can be safely terminated and deleted without affecting Windows or actively used apps. false if it is essential to Windows stability or an app the user likely needs.
recommendation: A short, direct action note.`;

async function callGemini(processNames: string[], cfg: AiConfig) {
  const { GoogleGenAI, Type } = await import("@google/genai");
  const ai = new GoogleGenAI({ apiKey: cfg.apiKey });
  const response = await ai.models.generateContent({
    model: cfg.model,
    contents: `Analyze these Windows process names: ${processNames.join(", ")}`,
    config: {
      systemInstruction: SYSTEM_PROMPT,
      responseMimeType: "application/json",
      responseSchema: {
        type: Type.OBJECT,
        properties: {
          results: {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              properties: {
                name:           { type: Type.STRING },
                status:         { type: Type.STRING, enum: ["safe", "system", "suspicious", "unknown"] },
                category:       { type: Type.STRING },
                description:    { type: Type.STRING },
                removable:      { type: Type.BOOLEAN },
                recommendation: { type: Type.STRING },
              },
              required: ["name", "status", "category", "description", "removable", "recommendation"],
            },
          },
        },
        required: ["results"],
      },
    },
  });
  const parsed = JSON.parse(response.text ?? "{}");
  const usage = response.usageMetadata;
  return {
    results: parsed.results as AnalysisResult[],
    inputTokens: usage?.promptTokenCount ?? 0,
    outputTokens: usage?.candidatesTokenCount ?? 0,
  };
}

async function callOpenAI(processNames: string[], cfg: AiConfig) {
  const { default: OpenAI } = await import("openai");
  const client = new OpenAI({ apiKey: cfg.apiKey });
  const completion = await client.chat.completions.create({
    model: cfg.model,
    response_format: { type: "json_object" },
    messages: [
      { role: "system", content: SYSTEM_PROMPT },
      { role: "user",   content: `Analyze these Windows process names: ${processNames.join(", ")}` },
    ],
  });
  const text = completion.choices[0]?.message?.content ?? "{}";
  const parsed = JSON.parse(text);
  return {
    results: parsed.results as AnalysisResult[],
    inputTokens: completion.usage?.prompt_tokens ?? 0,
    outputTokens: completion.usage?.completion_tokens ?? 0,
  };
}

async function callAnthropic(processNames: string[], cfg: AiConfig) {
  const Anthropic = (await import("@anthropic-ai/sdk")).default;
  const client = new Anthropic({ apiKey: cfg.apiKey });
  const message = await client.messages.create({
    model: cfg.model,
    max_tokens: 4096,
    system: SYSTEM_PROMPT,
    messages: [
      { role: "user", content: `Analyze these Windows process names: ${processNames.join(", ")}` },
    ],
  });
  const text = message.content[0].type === "text" ? message.content[0].text : "{}";
  const parsed = JSON.parse(text);
  return {
    results: parsed.results as AnalysisResult[],
    inputTokens: message.usage.input_tokens,
    outputTokens: message.usage.output_tokens,
  };
}

async function analyzeWithProvider(processNames: string[], cfg: AiConfig) {
  switch (cfg.provider) {
    case "gemini":    return callGemini(processNames, cfg);
    case "openai":    return callOpenAI(processNames, cfg);
    case "anthropic": return callAnthropic(processNames, cfg);
    default: throw new Error(`Unknown provider: ${cfg.provider}`);
  }
}

function estimateCost(provider: Provider, modelId: string, inputTokens: number, outputTokens: number) {
  const models = AI_MODELS[provider] as readonly { id: string; inputCost: number; outputCost: number }[];
  const model = models.find(m => m.id === modelId);
  if (!model) return 0;
  return (inputTokens / 1_000_000) * model.inputCost + (outputTokens / 1_000_000) * model.outputCost;
}

const app = express();
app.use(express.json({ limit: "1mb" }));

let systemState = {
  connected: false,
  lastUpdate: null as string | null,
  os: "",
  cpuUsage: 0,
  memory: { total: 0, used: 0, percent: 0 },
  processes: [] as object[],
  history: [] as { time: string; cpu: number; ram: number }[],
};

app.get("/api/status", (_req, res) => {
  res.json(systemState);
});

app.post("/api/report", (req, res) => {
  const { os, cpuUsage, memory, processes } = req.body;
  systemState = {
    ...systemState,
    connected: true,
    lastUpdate: new Date().toISOString(),
    os,
    cpuUsage,
    memory,
    processes: processes || [],
  };
  const point = {
    time: new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" }),
    cpu: cpuUsage,
    ram: memory.percent,
  };
  systemState.history = [...systemState.history, point].slice(-30);
  res.json({ success: true });
});

app.post("/api/disconnect", (_req, res) => {
  systemState.connected = false;
  res.json({ success: true });
});

app.get("/api/ai-config", (_req, res) => {
  if (!aiConfig) {
    res.json({ provider: null, model: null, models: AI_MODELS });
    return;
  }
  res.json({ provider: aiConfig.provider, model: aiConfig.model, models: AI_MODELS });
});

app.post("/api/ai-config", (req, res) => {
  const { provider, model, apiKey, useEnv } = req.body as {
    provider?: Provider;
    model?: string;
    apiKey?: string;
    useEnv?: boolean;
  };

  if (useEnv) {
    const fromEnv = loadConfig();
    if (fromEnv) {
      aiConfig = fromEnv;
      res.json({ success: true, provider: aiConfig.provider, model: aiConfig.model });
    } else {
      res.status(400).json({ error: "no_env_keys", message: "No API keys found in environment variables." });
    }
    return;
  }

  if (!provider || !model || !apiKey) {
    res.status(400).json({ error: "missing_fields" });
    return;
  }
  if (!(provider in AI_MODELS)) {
    res.status(400).json({ error: "invalid_provider" });
    return;
  }
  aiConfig = { provider, model, apiKey };
  // Note: on Vercel, this save won't persist across function instances
  try {
    const configPath = path.join(process.cwd(), "ai-config.json");
    fs.writeFileSync(configPath, JSON.stringify(aiConfig, null, 2), "utf-8");
  } catch {}
  res.json({ success: true });
});

app.post("/api/analyze", async (req, res) => {
  if (!aiConfig) {
    res.status(400).json({ error: "no_provider_configured" });
    return;
  }
  const { processes } = req.body as { processes: string[] };
  if (!Array.isArray(processes) || processes.length === 0) {
    res.status(400).json({ error: "no_processes" });
    return;
  }
  try {
    const { results, inputTokens, outputTokens } = await analyzeWithProvider(processes.slice(0, 50), aiConfig);
    const estimatedCostUsd = estimateCost(aiConfig.provider, aiConfig.model, inputTokens, outputTokens);
    res.json({
      results,
      usage: { inputTokens, outputTokens, estimatedCostUsd },
    });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    res.status(500).json({ error: "analysis_failed", message });
  }
});

export default app;
