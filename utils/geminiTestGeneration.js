import { GoogleGenAI } from "@google/genai";
import StandardPrompt from "../models/standardPromptModel.js";
import TeacherAIConfig from "../models/teacherAiConfigModel.js";
import { withGeminiRetry, parseFirstJsonObject } from "./geminiCommon.js";
import {
  recordAiTokenUsage,
  logAiUsage,
  recordAiCallLog,
} from "./aiTokenUsage.js";
import { getAiModel, getAiRetry } from "./aiConfig.js";
import {
  QUESTION_RESPONSE_SCHEMA,
  getSchemaGuidance,
  normalizeQuestion,
} from "./geminiAssignmentQuestions.js";

// Generates the question batch for a Create Test AI call. Structurally
// identical to generateAssignmentQuestions — same 4 classwork formats,
// same response schema, same normalisation — but the *prompts* and the
// *evidence bundle* differ:
//
//  - Standard prompt: creatingTestPrompt (post-lesson assessment framing).
//  - Teacher prompt : TeacherAIConfig.generatingTestPrompt.
//  - Evidence bundle: aggregated across every session in the picked
//    date range, plus every assignment in the same window — that's what
//    the spec calls "Session reports and Assignment reports within the
//    range of days".
//
// The hints[] the AI produces per question are used by the teacher and
// class-report path only; the video-app test page never shows them to a
// student during the sitting.

const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });

async function loadStandardPrompt() {
  try {
    const doc = await StandardPrompt.findOne({ key: "global" })
      .select("creatingTestPrompt")
      .lean();
    return (doc?.creatingTestPrompt || "").trim();
  } catch (err) {
    console.error("[TestGeneration] Failed to load StandardPrompt:", err);
    return "";
  }
}

async function loadTeacherTestPrompt(teacherId) {
  if (!teacherId) return "";
  try {
    const cfg = await TeacherAIConfig.findOne({ user: teacherId })
      .select("generatingTestPrompt")
      .lean();
    return (cfg?.generatingTestPrompt || "").trim();
  } catch (err) {
    console.error("[TestGeneration] Failed to load TeacherAIConfig:", err);
    return "";
  }
}

function formatCountsBlock(perFormatCounts) {
  return Object.entries(perFormatCounts)
    .filter(([, n]) => Number(n) > 0)
    .map(([fmt, n]) => `- ${fmt}: ${n}`)
    .join("\n");
}

// Renders the evidence bundle passed in by the controller. `bundle` mirrors
// the sessionReport shape used by generateAssignmentQuestions but extends it
// with an `assignmentQuestions` list so the test call sees both surfaces.
function buildEvidenceSnapshot(bundle) {
  const lines = [];
  if (bundle?.rangeLabel) lines.push(`Evidence window: ${bundle.rangeLabel}`);
  if (bundle?.lessonNames?.length) {
    lines.push(`Lessons covered: ${bundle.lessonNames.join(", ")}`);
  }

  const cw = Array.isArray(bundle?.classworkQuestions)
    ? bundle.classworkQuestions
    : [];
  lines.push(`Total classwork questions in range: ${cw.length}`);
  cw.forEach((q, qi) => {
    lines.push("");
    lines.push(`[Classwork Q${qi + 1}] ${q.question || "(no text)"}`);
    if (q.format) lines.push(`   Format: ${q.format}`);
    if (q.correctAnswer != null && q.correctAnswer !== "") {
      lines.push(`   Reference answer: ${stringifyAnswer(q.correctAnswer)}`);
    }
    const submitted = Array.isArray(q.submitted) ? q.submitted : [];
    submitted.forEach((s, si) => {
      const who = s?.studentName || s?.studentId || `Student ${si + 1}`;
      if (s?.feedback) {
        lines.push(`   - ${who} | last Part 2 feedback: ${s.feedback}`);
      }
    });
    const training = Array.isArray(q.trainingHistory) ? q.trainingHistory : [];
    training.forEach((entry, i) => {
      const who = entry?.studentName || entry?.studentId || `Student ${i + 1}`;
      const items = Array.isArray(entry?.part3) ? entry.part3 : [];
      items
        .map((s) => String(s ?? "").trim())
        .filter(Boolean)
        .forEach((text) => lines.push(`   - ${who} | Part 3: ${text}`));
    });
  });

  const asg = Array.isArray(bundle?.assignmentQuestions)
    ? bundle.assignmentQuestions
    : [];
  lines.push("");
  lines.push(`Total assignment questions in range: ${asg.length}`);
  asg.forEach((q, qi) => {
    lines.push("");
    lines.push(`[Assignment Q${qi + 1}] ${q.question || "(no text)"}`);
    if (q.format) lines.push(`   Format: ${q.format}`);
    if (q.correctAnswer != null && q.correctAnswer !== "") {
      lines.push(`   Reference answer: ${stringifyAnswer(q.correctAnswer)}`);
    }
    const submitted = Array.isArray(q.submitted) ? q.submitted : [];
    submitted.forEach((s, si) => {
      const who = s?.studentName || s?.studentId || `Student ${si + 1}`;
      if (s?.feedback) {
        lines.push(`   - ${who} | assignment feedback: ${s.feedback}`);
      }
    });
  });

  return lines.join("\n");
}

function stringifyAnswer(value) {
  if (value == null) return "";
  if (Array.isArray(value)) return value.map((x) => String(x ?? "")).join(" | ");
  if (typeof value === "object") {
    try {
      return JSON.stringify(value);
    } catch {
      return String(value);
    }
  }
  return String(value);
}

// Task 9 (Francis, 2026-12): strict check for math characters that Gemini
// left unwrapped. Strips every math segment first, then scans the remaining
// prose for patterns that unambiguously indicate bare math — Francis's
// examples (^, =, √) plus related math unicode and bare LaTeX commands.
function stripMathSegments(s) {
  return s.replace(
    /\\\([\s\S]*?\\\)|\\\[[\s\S]*?\\\]|\$\$[\s\S]*?\$\$|\$[\s\S]*?\$/g,
    "",
  );
}

function hasBareMathOutsideDelimiters(s) {
  if (typeof s !== "string" || !s.trim()) return false;
  const stripped = stripMathSegments(s);
  // Unambiguous math unicode left in prose.
  if (/[√≤≥±×÷π∞∑∫∂∇]/.test(stripped)) return true;
  // Bare LaTeX command outside a math segment. `\text{...}` is legit outside
  // math on its own (appears in blank placeholders), so skip it.
  if (
    /\\(frac|sqrt|sum|int|prod|lim|alpha|beta|theta|pi|sigma|omega|infty|cdot|times|div|geq|leq|neq|approx|left|right|hat|vec|overline|underline)\b/.test(
      stripped,
    )
  )
    return true;
  // Bare exponent ("x^2", "2^{10}", "e^-x") and bare subscript ("x_{1}").
  if (/[A-Za-z0-9]\^\{?[A-Za-z0-9\-+]/.test(stripped)) return true;
  if (/[A-Za-z0-9]_\{?[A-Za-z0-9]/.test(stripped)) return true;
  // Bare equality with an identifier on one side.
  if (/\b[A-Za-z][A-Za-z0-9]{0,2}\s*=\s*[A-Za-z0-9]/.test(stripped)) return true;
  return false;
}

function findQuestionsWithBareMath(questions) {
  const violations = [];
  for (let i = 0; i < questions.length; i += 1) {
    const q = questions[i] || {};
    const fields = [
      q.questionText,
      q.solution,
      ...(Array.isArray(q.options) ? q.options : []),
      ...(Array.isArray(q.blanks) ? q.blanks : []),
      ...(Array.isArray(q.correctAnswer) ? q.correctAnswer : []),
      ...(Array.isArray(q.hints) ? q.hints : []),
    ];
    if (fields.some(hasBareMathOutsideDelimiters)) {
      violations.push(i);
    }
  }
  return violations;
}

// Public entry point. Returns { questions, generation } with the same shape
// generateAssignmentQuestions returns, so the controller can persist a
// snapshot the same way.
export async function generateTestQuestions({
  evidenceBundle, // { rangeLabel, lessonNames, classworkQuestions, assignmentQuestions }
  perFormatCounts, // { mcq, "fill-blanks", handwriting, textbox } -> int
  course,
  topic,
  classroomPrompt,
  teacherId,
}) {
  const totalRequested = Object.values(perFormatCounts || {}).reduce(
    (n, v) => n + (Number(v) || 0),
    0,
  );
  if (!totalRequested) {
    throw new Error("perFormatCounts must request at least one question.");
  }

  const [standardPrompt, teacherPrompt, MODEL, retryCfg, schemaGuidance] =
    await Promise.all([
      loadStandardPrompt(),
      loadTeacherTestPrompt(teacherId),
      getAiModel(),
      getAiRetry("assignmentQuestions"),
      getSchemaGuidance(),
    ]);

  const systemInstruction = [
    schemaGuidance,
    standardPrompt,
    teacherPrompt,
    classroomPrompt,
    // Placeholder guard: without this the model has been observed to render
    // a fill-blanks blank as a runaway chain of `\_\_\_...` LaTeX escapes,
    // exhausting the output-token budget and truncating the JSON mid-string.
    // Pin the placeholder shape so it can never enter that state.
    "For any question with format \"fill-blanks\": render EACH blank in `questionText` as EXACTLY three ASCII underscores `___`. Never use more than three. Never use LaTeX-escaped underscores like `\\_`. The `blanks[]` array carries the label for each blank in order.",
  ]
    .filter(Boolean)
    .join("\n\n");

  const userMessage = [
    `Course: ${course || ""}`,
    `Topic: ${topic || evidenceBundle?.lessonNames?.[0] || ""}`,
    "",
    "Per-format counts requested:",
    formatCountsBlock(perFormatCounts) || "- (none)",
    "",
    "Evidence bundle (classwork + assignment questions in the picked date range, with the students' last Part 2 hint feedback and full Part 3 diagnostic history):",
    buildEvidenceSnapshot(evidenceBundle || {}),
  ].join("\n");

  // Inner helper so we can re-run the same generation with a tightened
  // system instruction when the first attempt leaves bare math in prose.
  async function runOnce(sysInstruction, attemptTag) {
    const res = await withGeminiRetry(
      () =>
        ai.models.generateContent({
          model: MODEL,
          contents: [{ role: "user", parts: [{ text: userMessage }] }],
          config: {
            systemInstruction: sysInstruction,
            responseMimeType: "application/json",
            responseSchema: QUESTION_RESPONSE_SCHEMA,
            // Hard ceiling. A well-formed response for the largest realistic test
            // fits in ~12k tokens; capping at 16k means a runaway generation
            // (see the fill-blanks placeholder guard in systemInstruction above)
            // fails fast on the API side instead of after burning 60k+ tokens.
            maxOutputTokens: 16384,
          },
        }),
      {
        maxAttempts: retryCfg.max,
        baseDelayMs: retryCfg.baseMs,
        maxDelayMs: retryCfg.capMs,
        tag: attemptTag,
      },
    );
    logAiUsage(null, res?.usageMetadata, attemptTag);
    await recordAiTokenUsage(res?.usageMetadata, {
      sessionId: null,
      tag: attemptTag,
    });
    const rawText = (res?.text || "").trim();
    await recordAiCallLog({
      tag: attemptTag,
      model: MODEL,
      teacherId,
      questionText: `Generate test: course=${course || ""} topic=${topic || ""} totalRequested=${totalRequested}`,
      studentAnswer: userMessage,
      aiResponseSummary: rawText,
      userPromptText: userMessage,
      standardPromptSnippet: standardPrompt,
      teacherPromptSnippet: teacherPrompt,
      usageMetadata: res?.usageMetadata,
    });
    const parsedBody = parseFirstJsonObject(rawText, { tag: attemptTag });
    if (!parsedBody) throw new Error("AI returned an invalid response.");
    const items = Array.isArray(parsedBody?.questions) ? parsedBody.questions : [];
    return items.map((q) => normalizeQuestion(q, { maxAiHints: 3 })).filter(Boolean);
  }

  let cleaned = await runOnce(systemInstruction, "TestQuestions");

  // Task 9 (Francis, 2026-12): validate each question's prose for bare math
  // characters left outside LaTeX delimiters. Francis's examples: `^`, `=`,
  // `√` in prose instead of inside `\(...\)`. If any question violates,
  // retry the whole batch ONCE with a tightened system instruction that
  // names the failure mode and shows concrete corrections. Per-question
  // retry would require forking the per-format counts; batch retry keeps
  // the generator simple and still honours the spec intent.
  const violations = findQuestionsWithBareMath(cleaned);
  if (violations.length > 0) {
    console.warn(
      `[TestQuestions] ${violations.length}/${cleaned.length} question(s) had bare math outside LaTeX delimiters — retrying once with tightened prompt.`,
    );
    const tightenedSystem = [
      systemInstruction,
      "CRITICAL: the previous attempt left bare math characters outside LaTeX delimiters in question text, options, blanks, correctAnswer, hints, or solution. REWRITE every question so that EVERY mathematical character — single variables (x, y, n), exponents (x^2 becomes \\(x^2\\)), subscripts, equalities (x = 5 becomes \\(x = 5\\)), square roots (√9 becomes \\(\\sqrt{9}\\)), fractions, comparison operators, and Greek letters — is inside \\( \\) inline delimiters (or \\[ \\] for display). No bare math characters in prose. Example correction: 'if x = 5, what is x^2?' must be written 'if \\(x = 5\\), what is \\(x^2\\)?'.",
    ].join("\n\n");
    const retryCleaned = await runOnce(tightenedSystem, "TestQuestions:retry");
    const retryViolations = findQuestionsWithBareMath(retryCleaned);
    if (retryViolations.length < violations.length) {
      console.log(
        `[TestQuestions] retry improved: ${retryViolations.length}/${retryCleaned.length} remaining violations — using retry result.`,
      );
      cleaned = retryCleaned;
    } else {
      console.warn(
        `[TestQuestions] retry did not improve (${retryViolations.length}/${retryCleaned.length} violations) — keeping original. Frontend fallback will handle rendering.`,
      );
    }
  }

  return {
    questions: cleaned,
    generation: {
      standardPrompt,
      teacherPrompt,
      sessionLessonName: (evidenceBundle?.lessonNames || []).join(", "),
      model: MODEL,
      generatedAt: new Date(),
    },
  };
}
