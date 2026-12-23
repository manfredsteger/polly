import { Router } from "express";
import { requireAuth, extractUserId } from "./common";
import {
  createPollFromDescription,
  refinePollSuggestion,
  getAiSettings,
  saveAiSettings,
  getEffectiveApiKey,
  getEffectiveApiUrl,
} from "../services/aiService";
import {
  aiRateLimitMiddleware,
  checkAiRateLimit,
  logAiUsage,
} from "../services/aiRateLimiterService";
import { transcribeLargeFile } from "../services/whisperService";
import { aiSettingsSchema } from "@shared/schema";
import { z } from "zod";
import { storage } from "../storage";
import { emailService } from "../services/emailService";
import { getRequestLanguage } from '../services/emailLanguage';
import { apiRateLimiter, pollCreationRateLimiter } from "../services/apiRateLimiterService";
import multer from "multer";
import type { Request, Response, NextFunction } from "express";

const router = Router();

// Voice input is a dictated poll description, not a file import. Uploads are held in
// memory, so the cap is kept close to what the transcription provider accepts in one piece.
export const MAX_AUDIO_UPLOAD_BYTES = 25 * 1024 * 1024;
export const TRANSCRIBE_RATE_LIMIT = { windowMs: 60 * 1000, maxRequests: 10 };

// MediaRecorder labels audio-only WebM as video/webm in some browsers.
const isAudioUpload = (mimeType: string) => mimeType.startsWith("audio/") || mimeType === "video/webm";

const audioUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_AUDIO_UPLOAD_BYTES, files: 1, fields: 5 },
  fileFilter: (_req, file, cb) => {
    if (isAudioUpload(file.mimetype)) return cb(null, true);
    cb(new multer.MulterError("LIMIT_UNEXPECTED_FILE", file.fieldname));
  },
});

// Per-client limit for transcription. The AI quota (aiRateLimitMiddleware) decides whether a
// client may use AI at all; this bounds how often audio is sent to the provider.
const transcribeRateLimiter = apiRateLimiter.createMiddleware("ai-transcribe", {
  ...TRANSCRIBE_RATE_LIMIT,
  message: "Zu viele Transkriptionen. Bitte warten Sie einen Moment.",
});

function audioUploadMiddleware(req: Request, res: Response, next: NextFunction): void {
  audioUpload.single("audio")(req, res, (err: unknown) => {
    if (!err) return next();
    if (err instanceof multer.MulterError && err.code === "LIMIT_FILE_SIZE") {
      res.status(413).json({
        success: false,
        error: `Audiodatei ist zu groß (maximal ${MAX_AUDIO_UPLOAD_BYTES / 1024 / 1024} MB)`,
      });
      return;
    }
    res.status(400).json({ success: false, error: "Ungültiger Audio-Upload" });
  });
}

type AiProviderModel = {
  id: string;
  object?: string;
  owned_by?: string;
};

type AiModelsFetchResult = {
  models: AiProviderModel[];
  fetchedAt: string;
  cached: boolean;
};

let aiModelsCache:
  | {
      baseUrl: string;
      expiresAt: number;
      models: AiProviderModel[];
      fetchedAt: string;
    }
  | null = null;
const AI_MODELS_CACHE_TTL_MS = 5 * 60 * 1000;

function getUpstreamAiMessage(err: unknown): string | null {
  if (!err || typeof err !== "object") return null;
  const candidate = err as {
    message?: unknown;
    error?: { message?: unknown } | unknown;
    response?: { data?: { error?: { message?: unknown } | unknown } | unknown } | unknown;
  };

  if (candidate.error && typeof candidate.error === "object" && typeof (candidate.error as any).message === "string") {
    return (candidate.error as any).message;
  }

  if (
    candidate.response &&
    typeof candidate.response === "object" &&
    (candidate.response as any).data &&
    typeof (candidate.response as any).data === "object" &&
    (candidate.response as any).data.error &&
    typeof (candidate.response as any).data.error === "object" &&
    typeof ((candidate.response as any).data.error as any).message === "string"
  ) {
    return ((candidate.response as any).data.error as any).message;
  }

  if (typeof candidate.message === "string" && !candidate.message.startsWith("AI_")) {
    return candidate.message;
  }

  return null;
}

function mapAiRouteError(err: unknown): { status: number; message: string; code: string } {
  const errorCode =
    err && typeof err === "object" && typeof (err as any).code === "string"
      ? (err as any).code
      : err && typeof err === "object" && typeof (err as any).message === "string"
      ? (err as any).message
      : "AI_REQUEST_FAILED";

  const messages: Record<string, { status: number; message: string }> = {
    AI_DISABLED: { status: 503, message: "KI-Funktion ist deaktiviert" },
    AI_NOT_CONFIGURED: { status: 503, message: "KI-API nicht konfiguriert" },
    AI_MODEL_LOADING: { status: 503, message: "Das KI-Modell wird gerade gestartet. Bitte in einer Minute erneut versuchen." },
    AI_EMPTY_RESPONSE: { status: 502, message: "Keine Antwort von der KI erhalten" },
    AI_INVALID_JSON: { status: 502, message: "Ungültige Antwort der KI" },
    AI_INVALID_STRUCTURE: { status: 502, message: "KI-Antwort hat unerwartetes Format" },
    AI_REQUEST_FAILED: { status: 502, message: "KI-Anfrage fehlgeschlagen" },
  };

  if (messages[errorCode]) {
    return { ...messages[errorCode], code: errorCode };
  }

  const upstreamStatus =
    err && typeof err === "object" && typeof (err as any).status === "number"
      ? (err as any).status
      : null;
  const upstreamMessage = getUpstreamAiMessage(err);

  if (upstreamStatus === 401 || upstreamStatus === 403) {
    return {
      status: 502,
      message: upstreamMessage || "KI-Anbieter hat die Anfrage abgelehnt",
      code: "AI_UPSTREAM_AUTH_FAILED",
    };
  }

  if (upstreamStatus === 404) {
    return {
      status: 502,
      message: upstreamMessage || "KI-Modell oder API-Endpunkt wurde nicht gefunden",
      code: "AI_UPSTREAM_NOT_FOUND",
    };
  }

  if (upstreamStatus === 400 || upstreamStatus === 422) {
    return {
      status: 502,
      message: upstreamMessage || "KI-Anfrage wurde vom Anbieter als ungültig zurückgewiesen",
      code: "AI_UPSTREAM_BAD_REQUEST",
    };
  }

  if (upstreamStatus === 429) {
    return {
      status: 503,
      message: upstreamMessage || "KI-Anbieter ist aktuell ausgelastet. Bitte später erneut versuchen.",
      code: "AI_UPSTREAM_RATE_LIMITED",
    };
  }

  if (upstreamStatus !== null) {
    return {
      status: 502,
      message: upstreamMessage || "KI-Anbieterfehler",
      code: `AI_UPSTREAM_${upstreamStatus}`,
    };
  }

  return {
    status: 500,
    message: upstreamMessage || "Interner Fehler",
    code: errorCode,
  };
}

async function requestProviderModels(baseUrl: string, apiKey: string): Promise<AiProviderModel[]> {
  const response = await fetch(`${baseUrl}/models`, {
    method: "GET",
    headers: {
      Accept: "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
  });

  const rawText = await response.text();
  let parsedBody: unknown = null;

  try {
    parsedBody = rawText ? JSON.parse(rawText) : null;
  } catch {
    parsedBody = rawText;
  }

  if (!response.ok) {
    const error = new Error(`Model list request failed with ${response.status}`) as Error & {
      status?: number;
      response?: { data?: unknown };
    };
    error.status = response.status;
    error.response = { data: parsedBody };
    throw error;
  }

  const data = parsedBody && typeof parsedBody === "object" && Array.isArray((parsedBody as any).data)
    ? (parsedBody as any).data
    : [];

  return data
    .filter((entry: unknown): entry is AiProviderModel => !!entry && typeof entry === "object" && typeof (entry as any).id === "string")
    .map((entry: AiProviderModel) => ({
      id: entry.id,
      object: typeof entry.object === "string" ? entry.object : undefined,
      owned_by: typeof entry.owned_by === "string" ? entry.owned_by : undefined,
    }))
    .sort((a: AiProviderModel, b: AiProviderModel) => a.id.localeCompare(b.id));
}

async function fetchProviderModels(): Promise<AiModelsFetchResult> {
  const settings = await getAiSettings();
  const apiKey = getEffectiveApiKey(settings);
  if (!apiKey) {
    throw new Error("AI_NOT_CONFIGURED");
  }

  const baseUrl = getEffectiveApiUrl(settings).replace(/\/+$/, "");
  if (aiModelsCache && aiModelsCache.baseUrl === baseUrl && Date.now() < aiModelsCache.expiresAt) {
    return { models: aiModelsCache.models, fetchedAt: aiModelsCache.fetchedAt, cached: true };
  }

  const models = await requestProviderModels(baseUrl, apiKey);
  const fetchedAt = new Date().toISOString();
  aiModelsCache = {
    baseUrl,
    expiresAt: Date.now() + AI_MODELS_CACHE_TTL_MS,
    models,
    fetchedAt,
  };

  return { models, fetchedAt, cached: false };
}

async function checkKeyAgainstProvider(baseUrl: string, apiKey: string | null): Promise<{
  configured: boolean;
  ok: boolean;
  status: number | null;
  message: string;
  modelCount: number;
}> {
  if (!apiKey) {
    return {
      configured: false,
      ok: false,
      status: null,
      message: "No key configured",
      modelCount: 0,
    };
  }

  try {
    const models = await requestProviderModels(baseUrl, apiKey);
    return {
      configured: true,
      ok: true,
      status: 200,
      message: "Connection successful",
      modelCount: models.length,
    };
  } catch (err) {
    const mapped = mapAiRouteError(err);
    const upstreamStatus =
      err && typeof err === "object" && typeof (err as any).status === "number"
        ? (err as any).status
        : null;
    return {
      configured: true,
      ok: false,
      status: upstreamStatus ?? mapped.status,
      message: mapped.message,
      modelCount: 0,
    };
  }
}

// POST /api/v1/ai/transcribe — Audio → Text via GWDG Whisper
// The limiters run before the upload is read, so a refused request never buffers a file.
router.post("/transcribe", transcribeRateLimiter, aiRateLimitMiddleware, audioUploadMiddleware, async (req, res) => {
  try {
    const transcribeSettings = await getAiSettings();
    if (!getEffectiveApiKey(transcribeSettings)) {
      return res.status(503).json({ success: false, error: "AI API nicht konfiguriert" });
    }

    const file = req.file;
    if (!file) {
      return res.status(400).json({ success: false, error: "Keine Audiodatei gefunden" });
    }

    const language = typeof req.body.language === "string" ? req.body.language : undefined;
    const mimeType = file.mimetype || "audio/webm";

    console.log(`[Transcribe] ${file.originalname}, ${(file.size / 1024 / 1024).toFixed(2)} MB, ${mimeType}`);

    const result = await transcribeLargeFile(file.buffer, mimeType, language);

    if (!result.success) {
      return res.status(500).json({ success: false, error: result.error });
    }

    return res.json({ success: true, text: result.text, language: result.language });
  } catch (error) {
    console.error("[Transcribe] Error:", error);
    return res.status(500).json({
      success: false,
      error: "Transkription fehlgeschlagen",
    });
  }
});

// GET /api/v1/ai/status — public (shows enabled state + quota for current user)
router.get("/status", async (req, res) => {
  try {
    const settings = await getAiSettings();
    const userId = (req.session as any)?.userId ?? null;
    const role: "guest" | "user" | "admin" =
      userId === null ? "guest" : "user";
    const sessionId =
      req.cookies?.["polly.sid"] ||
      (req.headers["x-session-id"] as string) ||
      req.ip ||
      "unknown";

    const rateCheck = await checkAiRateLimit(userId, role, sessionId);

    res.json({
      enabled: settings.enabled,
      apiConfigured: !!getEffectiveApiKey(settings),
      model: settings.model,
      canUse: rateCheck.allowed,
      remaining: rateCheck.remaining,
      reason: rateCheck.reason,
      resetAt: rateCheck.resetAt?.toISOString() ?? null,
      limits: {
        guest: settings.guestLimits,
        user: settings.userLimits,
        admin: settings.adminLimits,
      },
    });
  } catch (err) {
    console.error("[AI] Status error:", err);
    res.status(500).json({ error: "Interner Fehler" });
  }
});

// POST /api/v1/ai/create-poll — rate-limited, creates or refines poll suggestion
router.post("/create-poll", aiRateLimitMiddleware, async (req, res) => {
  const schema = z.object({
    description: z.string().min(5).max(10000),
    language: z.enum(["de", "en"]).default("de"),
    refinement: z.string().min(3).max(3000).optional(),
    previousSuggestion: z.object({
      pollType: z.enum(["schedule", "survey", "organization"]),
      title: z.string(),
      description: z.string(),
      options: z.array(z.union([z.string(), z.object({ text: z.string(), isFreeText: z.boolean().optional() })])),
      settings: z.record(z.boolean()).optional(),
    }).optional(),
  });

  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    return res
      .status(400)
      .json({ error: "Ungültige Eingabe", details: parsed.error.errors });
  }

  const { description, language, refinement, previousSuggestion } = parsed.data;
  const userId = (req as any).aiUserId ?? null;
  const sessionId = (req as any).aiSessionId ?? "unknown";
  const settings = await getAiSettings();
  const model = process.env.AI_MODEL || settings.model;
  const isRefinement = !!(refinement && previousSuggestion);

  try {
    const suggestion = isRefinement
      ? await refinePollSuggestion(description, previousSuggestion as any, refinement!, language)
      : await createPollFromDescription(description, language);

    await logAiUsage({
      userId,
      sessionId,
      endpoint: isRefinement ? "refine-poll" : "create-poll",
      model,
      success: true,
    });

    res.json({ suggestion });
  } catch (err: any) {
    await logAiUsage({
      userId,
      sessionId,
      endpoint: isRefinement ? "refine-poll" : "create-poll",
      model,
      success: false,
      errorMessage:
        err && typeof err === "object" && typeof err.message === "string"
          ? err.message
          : "AI_REQUEST_FAILED",
    });

    const mapped = mapAiRouteError(err);
    console.error("[AI] create-poll error:", mapped.code, err);
    res.status(mapped.status).json({ error: mapped.message, code: mapped.code });
  }
});

// POST /api/v1/ai/apply — create a poll directly from an AI suggestion
router.post("/apply", pollCreationRateLimiter, async (req, res) => {
  const settingsSchema = z.object({
    resultsPublic: z.boolean().optional(),
    allowVoteEdit: z.boolean().optional(),
    allowVoteWithdrawal: z.boolean().optional(),
    allowMaybe: z.boolean().optional(),
    allowMultipleSlots: z.boolean().optional(),
  });

  const schema = z.object({
    suggestion: z.object({
      pollType: z.enum(["schedule", "survey", "organization"]),
      title: z.string().min(1).max(200),
      description: z.string().optional(),
      options: z.array(z.union([z.string().min(1), z.object({ text: z.string().min(1), isFreeText: z.boolean().optional() })])).min(1),
      settings: settingsSchema.optional(),
    }),
    settings: settingsSchema,
    creatorEmail: z.string().email().optional(),
  });

  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: "Ungültige Eingabe", details: parsed.error.errors });
  }

  const { suggestion, settings, creatorEmail: bodyEmail } = parsed.data;

  let userId: number | null = null;
  let creatorEmail: string | null = null;

  const authenticatedUserId = await extractUserId(req as any);
  if (authenticatedUserId) {
    const sessionUser = await storage.getUser(authenticatedUserId);
    if (!sessionUser) return res.status(401).json({ error: "Ungültige Session" });
    userId = sessionUser.id;
    creatorEmail = sessionUser.email;
  } else {
    const customization = await storage.getCustomizationSettings();
    if (customization.guestAccess?.allowGuestPollCreation === false) {
      return res.status(403).json({
        error: "Das Erstellen von Umfragen ist nur für angemeldete Benutzer möglich. Bitte melden Sie sich an.",
        errorCode: "GUEST_POLL_CREATION_DISABLED",
      });
    }
    creatorEmail = bodyEmail || null;
    if (creatorEmail) {
      const registeredUser = await storage.getUserByEmail(creatorEmail.toLowerCase().trim());
      if (registeredUser) {
        return res.status(409).json({
          error: "Diese E-Mail-Adresse gehört zu einem registrierten Konto. Bitte melden Sie sich an.",
          errorCode: "REQUIRES_LOGIN",
        });
      }
    }
  }

  // Transform options per poll type
  const transformedOptions = suggestion.options.map((rawOpt, index) => {
    const opt = typeof rawOpt === 'string' ? rawOpt : (rawOpt as any).text || String(rawOpt);
    if (suggestion.pollType === "schedule") {
      const match = opt.match(/^(\d{1,2})\.(\d{1,2})\.(\d{4})\s+(\d{2}:\d{2})\s*-\s*(\d{2}:\d{2})/);
      if (match) {
        const [, day, month, year, startH, endH] = match;
        const d = new Date(parseInt(year), parseInt(month) - 1, parseInt(day));
        const startTime = new Date(d.toDateString() + " " + startH);
        const endTime = new Date(d.toDateString() + " " + endH);
        return {
          text: opt,
          startTime: isNaN(startTime.getTime()) ? null : startTime,
          endTime: isNaN(endTime.getTime()) ? null : endTime,
          maxCapacity: null,
          order: index,
          pollId: "",
        };
      }
      return { text: opt, startTime: null, endTime: null, maxCapacity: null, order: index, pollId: "" };
    }

    if (suggestion.pollType === "organization") {
      const timeMatch = opt.match(/(\d{2}:\d{2})\s*-\s*(\d{2}:\d{2})/);
      const capMatch = opt.match(/\(max\.?\s*(\d+)/i);
      let cleanText = opt;
      if (timeMatch) {
        const timeIndex = opt.indexOf(timeMatch[0]);
        const before = opt.substring(0, timeIndex).trim();
        cleanText = before || opt;
      }
      cleanText = cleanText.replace(/\(max\.?\s*\d+[^)]*\)/gi, "").trim() || opt;
      return {
        text: cleanText,
        startTime: null,
        endTime: null,
        maxCapacity: capMatch ? parseInt(capMatch[1]) : null,
        order: index,
        pollId: "",
      };
    }

    return { text: opt, startTime: null, endTime: null, maxCapacity: null, order: index, pollId: "" };
  });

  // Merge settings: AI defaults overridden by user toggles
  const finalSettings = { ...suggestion.settings, ...settings };

  const pollData = {
    title: suggestion.title,
    description: suggestion.description || "",
    type: suggestion.pollType,
    userId,
    creatorEmail,
    expiresAt: undefined,
    enableExpiryReminder: false,
    expiryReminderHours: 24,
    allowMultipleSlots: finalSettings.allowMultipleSlots ?? (suggestion.pollType === "organization" ? false : true),
    allowVoteEdit: finalSettings.allowVoteEdit ?? false,
    allowVoteWithdrawal: finalSettings.allowVoteWithdrawal ?? false,
    resultsPublic: finalSettings.resultsPublic ?? true,
    isTestData: (req as any).isTestMode === true,
    // Remember the creator's UI language for later organizer mails (new votes, results).
    creatorLanguage: getRequestLanguage(req) ?? null,
  };

  try {
    const result = await storage.createPoll(pollData, transformedOptions as any);

    if (creatorEmail) {
      const { getBaseUrl } = await import("../utils/baseUrl");
      const baseUrl = getBaseUrl();
      const publicLink = `${baseUrl}/poll/${result.poll.publicToken}`;
      const adminLink = `${baseUrl}/admin/${result.poll.adminToken}`;
      await emailService.sendPollCreationEmails(
        creatorEmail,
        suggestion.title,
        publicLink,
        adminLink,
        suggestion.pollType,
        userId !== null,
        getRequestLanguage(req)
      );
    }

    res.json({
      poll: { ...result.poll, options: result.options },
      publicToken: result.publicToken,
      adminToken: result.adminToken,
    });
  } catch (err) {
    console.error("[AI] apply error:", err);
    res.status(500).json({ error: "Fehler beim Erstellen der Umfrage" });
  }
});

// GET /api/v1/admin/ai/settings — admin only
router.get("/admin/settings", requireAuth, async (req, res) => {
  try {
    const user = await import("../storage").then((m) =>
      m.storage.getUser((req.session as any).userId)
    );
    if (!user || user.role !== "admin") {
      return res.status(403).json({ error: "Nur für Administratoren" });
    }

    const settings = await getAiSettings();
    const safeSettings = { ...settings, apiKey: undefined, apiKeyFallback: undefined };
    res.json({
      settings: safeSettings,
      apiConfigured: !!getEffectiveApiKey(settings),
      fallbackConfigured: !!(process.env.AI_API_KEY_FALLBACK || settings.apiKeyFallback),
      hasApiKey: !!settings.apiKey,
      hasApiKeyFallback: !!settings.apiKeyFallback,
      apiKeyViaEnv: !!process.env.AI_API_KEY,
      apiKeyFallbackViaEnv: !!process.env.AI_API_KEY_FALLBACK,
      apiUrlViaEnv: !!process.env.AI_API_URL,
      envModel: process.env.AI_MODEL || null,
      envApiUrl: process.env.AI_API_URL || null,
    });
  } catch (err) {
    console.error("[AI] Admin settings GET error:", err);
    res.status(500).json({ error: "Interner Fehler" });
  }
});

// GET /api/v1/ai/models — admin only, live provider model list
router.get("/models", requireAuth, async (req, res) => {
  try {
    const user = await import("../storage").then((m) =>
      m.storage.getUser((req.session as any).userId)
    );
    if (!user || user.role !== "admin") {
      return res.status(403).json({ error: "Nur für Administratoren" });
    }

    const settings = await getAiSettings();
    const activeModel = process.env.AI_MODEL || settings.model || null;
    const activeBaseUrl = getEffectiveApiUrl(settings);
    const result = await fetchProviderModels();

    res.json({
      models: result.models,
      fetchedAt: result.fetchedAt,
      cached: result.cached,
      activeModel,
      activeBaseUrl,
    });
  } catch (err) {
    const mapped = mapAiRouteError(err);
    console.error("[AI] Models GET error:", mapped.code, err);
    res.status(mapped.status).json({ error: mapped.message, code: mapped.code, models: [] });
  }
});

// POST /api/v1/ai/admin/check — admin only, manual provider/key status check
router.post("/admin/check", requireAuth, async (req, res) => {
  try {
    const user = await import("../storage").then((m) =>
      m.storage.getUser((req.session as any).userId)
    );
    if (!user || user.role !== "admin") {
      return res.status(403).json({ error: "Nur für Administratoren" });
    }

    const settings = await getAiSettings();
    const baseUrl = getEffectiveApiUrl(settings).replace(/\/+$/, "");
    const primaryKey = getEffectiveApiKey(settings);
    const fallbackKey = getEffectiveApiKey(settings, true) || null;
    const activeModel = process.env.AI_MODEL || settings.model || null;
    const checkedAt = new Date().toISOString();

    const [primary, fallback] = await Promise.all([
      checkKeyAgainstProvider(baseUrl, primaryKey || null),
      checkKeyAgainstProvider(baseUrl, fallbackKey),
    ]);

    const modelsResult = primary.ok ? await fetchProviderModels() : null;
    const liveModelIds = modelsResult?.models.map((model) => model.id) || [];
    const allowedModels = settings.allowedModels || [];

    res.json({
      checkedAt,
      baseUrl,
      activeModel,
      allowedModels,
      primary,
      fallback,
      liveModelsAvailable: primary.ok,
      liveModelCount: liveModelIds.length,
      activeModelAdvertised: !!activeModel && liveModelIds.includes(activeModel),
      allowedModelsAdvertised: allowedModels.filter((modelId) => liveModelIds.includes(modelId)),
      missingAllowedModels: allowedModels.filter((modelId) => !liveModelIds.includes(modelId)),
    });
  } catch (err) {
    const mapped = mapAiRouteError(err);
    console.error("[AI] Admin check error:", mapped.code, err);
    res.status(mapped.status).json({ error: mapped.message, code: mapped.code });
  }
});

// PUT /api/v1/admin/ai/settings — admin only
router.put("/admin/settings", requireAuth, async (req, res) => {
  try {
    const user = await import("../storage").then((m) =>
      m.storage.getUser((req.session as any).userId)
    );
    if (!user || user.role !== "admin") {
      return res.status(403).json({ error: "Nur für Administratoren" });
    }

    const parsed = aiSettingsSchema.safeParse(req.body);
    if (!parsed.success) {
      return res
        .status(400)
        .json({ error: "Ungültige Einstellungen", details: parsed.error.errors });
    }

    const existing = await getAiSettings();
    const toSave = { ...parsed.data };
    if (toSave.apiKey === "__CLEAR__") {
      toSave.apiKey = "";
    } else if (!toSave.apiKey && existing.apiKey) {
      toSave.apiKey = existing.apiKey;
    }
    if (toSave.apiKeyFallback === "__CLEAR__") {
      toSave.apiKeyFallback = "";
    } else if (!toSave.apiKeyFallback && existing.apiKeyFallback) {
      toSave.apiKeyFallback = existing.apiKeyFallback;
    }

    await saveAiSettings(toSave);
    const safeResponse = { ...toSave, apiKey: undefined, apiKeyFallback: undefined };
    res.json({ success: true, settings: safeResponse });
  } catch (err) {
    console.error("[AI] Admin settings PUT error:", err);
    res.status(500).json({ error: "Interner Fehler" });
  }
});

// GET /api/v1/admin/ai/usage — admin only, last 24h usage stats
router.get("/admin/usage", requireAuth, async (req, res) => {
  try {
    const user = await import("../storage").then((m) =>
      m.storage.getUser((req.session as any).userId)
    );
    if (!user || user.role !== "admin") {
      return res.status(403).json({ error: "Nur für Administratoren" });
    }

    const { db } = await import("../db");
    const { aiUsageLogs } = await import("@shared/schema");
    const { gte, sql } = await import("drizzle-orm");

    const since24h = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const logs = await db
      .select()
      .from(aiUsageLogs)
      .where(gte(aiUsageLogs.createdAt, since24h))
      .orderBy(aiUsageLogs.createdAt);

    const total = logs.length;
    const successful = logs.filter((l) => l.success).length;
    const failed = total - successful;
    const uniqueUsers = new Set(logs.map((l) => l.userId).filter(Boolean)).size;
    const uniqueGuests = new Set(logs.map((l) => (!l.userId ? l.sessionId : null)).filter(Boolean)).size;

    res.json({
      total,
      successful,
      failed,
      uniqueUsers,
      uniqueGuests,
      logs: logs.slice(-50), // last 50 entries
    });
  } catch (err) {
    console.error("[AI] Admin usage GET error:", err);
    res.status(500).json({ error: "Interner Fehler" });
  }
});

export default router;
