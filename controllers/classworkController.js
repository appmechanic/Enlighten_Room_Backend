import { Parser as Json2csvParser } from 'json2csv';
import { PutObjectCommand } from '@aws-sdk/client-s3';
import mongoose from 'mongoose';
import ClassworkModel from '../models/ClassworkModel.js';
import ClassworkAiReport from '../models/ClassworkAiReportModel.js';
import Classroom from '../models/classroomModel.js';
import Session from '../models/SessionModel.js';
import Lesson from '../models/LessonModel.js';
import User from '../models/user.js';
import {
  getClassworkAiFeedback,
  getClassworkAiFeedbackStream,
  warmClassworkFeedbackCache,
} from '../utils/geminiClassworkFeedback.js';
import {
  fingerprintAnswer,
  buildCacheKey as buildFeedbackCacheKey,
  getCachedFeedback,
  setCachedFeedback,
} from '../utils/classworkFeedbackCache.js';
import { tryFastPathAiResult } from '../utils/classworkFastPath.js';
import { precomputeStandardSolution } from '../utils/geminiClassworkPrecompute.js';
import { generateClassReportSummary } from '../utils/geminiClassReportSummary.js';
import { resolveInstructionLanguage } from '../utils/geminiCommon.js';
import { getExpiryState, getQuestionAiExpirySeconds, getQuestionExpirySeconds, getQuestionTimerStart, isValidExpirySeconds } from '../utils/classworkExpiry.js';
import { s3 } from '../utils/s3.js';
import nodemailer from "nodemailer";

const bucketName = process.env.DO_SPACE_BUCKET;
const spaceEndpoint = process.env.DO_SPACE_ENDPOINT;

// Coerce whatever the AI (or a caller) provides into a string[] so downstream
// code can always spread it safely. Strings become one-element arrays; falsy
// values become []; arrays are copied and their entries stringified.
function toStringArray(value) {
  if (Array.isArray(value)) {
    return value.map((v) => String(v ?? ''));
  }
  if (value == null || value === '') return [];
  return [String(value)];
}

// Default shape returned when the AI is skipped (aiExpired) or fails. Matches
// the admin StandardPrompt schema: `{ correct, hintStream, part1[], part2[],
// part3[], advancedChallenge{ congratulations, question } }`.
function emptyAiFeedback() {
  return {
    correct: false,
    hintStream: '',
    part1: [],
    part2: [],
    part3: [],
    advancedChallenge: { congratulations: '', question: '' },
    standardSolution: '',
    commonMistake: { title: '', isCommon: false, answerLatex: '' },
  };
}

// Projects a stored ClassworkAiReport document into the wire shape consumed
// by the teacher/student report renderers. Walks `interactions` backwards
// once to surface the latest advanced-challenge question (the mastery-mode
// bonus prompt).
export function projectAiReport(report, { includeStudentAnswer = false } = {}) {
  const interactions = Array.isArray(report?.interactions) ? report.interactions : [];

  let latestAdvancedQuestion = '';
  for (let i = interactions.length - 1; i >= 0; i -= 1) {
    const q = interactions[i]?.advancedChallenge?.question;
    if (q) { latestAdvancedQuestion = q; break; }
  }

  // Report renderers want the FULL last WRONG interaction that immediately
  // preceded the student's most recent correct answer — the wrong answer,
  // its live hint, part1/2/3, and any bonus challenge the AI attached.
  // Falls back to `null` when the student never got it right, or when their
  // very first attempt was correct (no wrong to precede).
  let lastWrongInteraction = null;
  const lastCorrectIdx = (() => {
    for (let i = interactions.length - 1; i >= 0; i -= 1) {
      if (interactions[i]?.correct) return i;
    }
    return -1;
  })();
  if (lastCorrectIdx > 0) {
    for (let i = lastCorrectIdx - 1; i >= 0; i -= 1) {
      const it = interactions[i];
      if (it && !it.correct) {
        lastWrongInteraction = {
          interactionId: it._id || null,
          previousInteractionId: it.previousInteractionId || null,
          questionText: it.questionText || '',
          ...(includeStudentAnswer ? { studentAnswer: it.studentAnswer } : {}),
          hintStream: it.hintStream || '',
          part1: toStringArray(it.part1),
          part2: toStringArray(it.part2),
          part3: toStringArray(it.part3),
          standardSolution: it.standardSolution || '',
          commonMistake: {
            title: it.commonMistake?.title || '',
            isCommon: Boolean(it.commonMistake?.isCommon),
            answerLatex: it.commonMistake?.answerLatex || '',
          },
          advancedChallenge: {
            congratulations: it.advancedChallenge?.congratulations || '',
            question: it.advancedChallenge?.question || '',
          },
          timestamp: it.timestamp || null,
        };
        break;
      }
    }
  }

  return {
    lastHintStream: report?.lastHintStream || '',
    originalQuestion: report?.originalQuestion || '',
    latestAdvancedQuestion,
    lastWrongInteraction,
    trainingHistory: (report?.trainingHistory || []).map((entry) => ({
      interactionId: entry.interactionId || null,
      part3: toStringArray(entry.part3),
      timestamp: entry.timestamp || null,
    })),
    interactions: interactions.map((it) => ({
      interactionId: it._id || null,
      previousInteractionId: it.previousInteractionId || null,
      questionText: it.questionText || '',
      ...(includeStudentAnswer ? { studentAnswer: it.studentAnswer } : {}),
      hintStream: it.hintStream || '',
      part1: toStringArray(it.part1),
      part2: toStringArray(it.part2),
      part3: toStringArray(it.part3),
      standardSolution: it.standardSolution || '',
      commonMistake: {
        title: it.commonMistake?.title || '',
        isCommon: Boolean(it.commonMistake?.isCommon),
        answerLatex: it.commonMistake?.answerLatex || '',
      },
      advancedChallenge: {
        congratulations: it.advancedChallenge?.congratulations || '',
        question: it.advancedChallenge?.question || '',
      },
      correct: Boolean(it.correct),
      timestamp: it.timestamp || null,
    })),
  };
}

// Pulled-down view of the AI feedback we ship to the student frontend in the
// `ai` field on /submit and on the SSE `done` event. Keeps part3 (diagnostic
// training) off the wire — it belongs only on the teacher report.
function projectAiForStudent(aiResult) {
  return {
    correct: Boolean(aiResult?.correct),
    hintStream: aiResult?.hintStream || '',
    part1: toStringArray(aiResult?.part1),
    part2: toStringArray(aiResult?.part2),
    advancedChallenge: {
      congratulations: aiResult?.advancedChallenge?.congratulations || '',
      question: aiResult?.advancedChallenge?.question || '',
    },
  };
}

function normalizeGradeLevel(input) {
  const n = Number(input);
  if (!Number.isFinite(n) || n <= 0) return null;
  return Math.round(n);
}

function resolveCommonMistakeThreshold({ classSize, gradeLevel }) {
  const size = Number(classSize) > 0 ? Number(classSize) : 0;
  if (size <= 7) return 0;
  if (size > 15) return 2;
  if (gradeLevel != null && gradeLevel >= 10) return 1;
  return 2;
}

function buildCachedContext(question) {
  const mistakes = Array.isArray(question?.commonMistakeBank)
    ? question.commonMistakeBank.map((m) => ({
        title: String(m?.title || '').trim(),
        studentAnswer: String(m?.studentAnswer || '').trim(),
        feedback: String(m?.feedback || '').trim(),
        answerLatex: String(m?.answerLatex || '').trim(),
      }))
        .filter((m) => m.title)
    : [];

  return {
    standardSolution: String(question?.standardSolution || '').trim(),
    commonMistakes: mistakes,
  };
}

function normalizeMistakeTitle(input) {
  return String(input || '')
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase();
}

const transporter = nodemailer.createTransport({
  service: "gmail", // or your SMTP provider
  auth: {
    user: process.env.NODEMAILER_EMAIL,
    pass: process.env.NODEMAILER_PASSCODE,
  },
});

 
// Placeholder for sending email with attachment (implement with your email service)
async function sendEmailWithAttachment({ to, subject, text, attachment, filename }) {
  // Add try-catch and support for attachments
  try {
    console.log(`[EMAIL] To: ${to}, Subject: ${subject}, Filename: ${filename}`);
    const mailOptions = {
      from: process.env.NODEMAILER_EMAIL,
      to: to,
      subject: `${subject}`,
      text: `${text}`,
      attachments: attachment && filename ? [
        {
          filename: filename,
          content: attachment,
        },
      ] : [],
    };
    await transporter.sendMail(mailOptions);
    console.log(`✅ Email sent to ${to}`);
    return true;
  } catch (err) {
    console.error(`❌ Failed to send email to ${to}:`, err);
    throw err;
  }
}

function getSpacesPublicUrl(key) {
  if (!bucketName || !spaceEndpoint) {
    throw new Error('DigitalOcean Spaces configuration is missing.');
  }

  const endpoint = new URL(spaceEndpoint);
  return `${endpoint.protocol}//${bucketName}.${endpoint.host}/${key}`;
}

function parseBase64Image(dataUrl) {
  if (typeof dataUrl !== 'string') {
    return null;
  }

  const match = dataUrl.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/);
  if (!match) {
    return null;
  }

  return {
    mimeType: match[1],
    buffer: Buffer.from(match[2], 'base64'),
  };
}

function getImageExtension(mimeType) {
  switch (mimeType) {
    case 'image/jpeg':
      return 'jpg';
    case 'image/png':
      return 'png';
    case 'image/webp':
      return 'webp';
    case 'image/gif':
      return 'gif';
    default:
      return 'bin';
  }
}

async function uploadAnswerImageToSpaces({ roomId, questionId, studentId, imageData }) {
  const parsedImage = parseBase64Image(imageData);

  if (!parsedImage) {
    return null;
  }

  const extension = getImageExtension(parsedImage.mimeType);
  const key = `photos/classwork-answers/${roomId}/${questionId}-${studentId}-${Date.now()}.${extension}`;

  await s3.send(
    new PutObjectCommand({
      Bucket: bucketName,
      Key: key,
      Body: parsedImage.buffer,
      ContentType: parsedImage.mimeType,
      ACL: 'public-read',
    })
  );

  return getSpacesPublicUrl(key);
}

// Fires the S3 upload of the handwriting bytes without blocking. Returns a
// promise that resolves to the CDN URL (or "" on failure) — callers await it
// AFTER the Gemini call so the upload runs in parallel with generation.
// Previously the upload was awaited BEFORE the Gemini call, adding 0.5-2s to
// every handwriting submission for bytes we already had in memory.
function startAnswerImageUpload({ roomId, questionId, studentId, imageData }) {
  if (!imageData || !/^data:image\//i.test(String(imageData))) {
    return Promise.resolve('');
  }
  return uploadAnswerImageToSpaces({ roomId, questionId, studentId, imageData })
    .then((url) => {
      console.log('[normalizeSubmittedAnswer] Background upload finished.', {
        questionId,
        studentId,
        imageUrl: url || '(null)',
      });
      return url || '';
    })
    .catch((err) => {
      console.error('[normalizeSubmittedAnswer] Background upload failed:', err);
      return '';
    });
}

// Returns { answer, uploadPromise } — the answer is safe to hand to the AI
// path immediately; the uploadPromise must be awaited before persisting so the
// Mongo doc gets the CDN URL for later teacher-side rendering. For any format
// other than handwriting there's nothing to upload and uploadPromise resolves
// synchronously to "".
function normalizeSubmittedAnswer(answer, format, metadata = {}) {
  console.log('[normalizeSubmittedAnswer] Received answer payload:', {
    format,
    roomId: metadata.roomId,
    questionId: metadata.questionId,
    studentId: metadata.studentId,
    answerType: Array.isArray(answer) ? 'array' : typeof answer,
    hasImageData: Boolean(answer && typeof answer === 'object' && answer.imageData),
    hasImageUrl: Boolean(answer && typeof answer === 'object' && answer.imageUrl),
    hasText: Boolean(
      typeof answer === 'string'
        ? answer.trim()
        : answer && typeof answer === 'object' && typeof answer.text === 'string' && answer.text.trim()
    ),
  });

  if (format !== 'handwriting') {
    console.log('[normalizeSubmittedAnswer] Non-handwriting answer kept as-is.');
    return { answer, uploadPromise: Promise.resolve('') };
  }

  if (typeof answer === 'string') {
    if (!/^data:image\//i.test(answer)) {
      console.log('[normalizeSubmittedAnswer] Handwriting answer received as plain text.');
      return { answer, uploadPromise: Promise.resolve('') };
    }

    // Kick off the upload but do NOT await. Hand the base64 straight to the
    // AI path via imageData so Gemini reads it inline without a CDN round trip.
    const uploadPromise = startAnswerImageUpload({
      roomId: metadata.roomId,
      questionId: metadata.questionId,
      studentId: metadata.studentId,
      imageData: answer,
    });

    return {
      answer: {
        type: 'image',
        imageData: answer,
        imageUrl: '',
        text: 'Handwritten answer submitted as image.',
      },
      uploadPromise,
    };
  }

  if (!answer || typeof answer !== 'object' || Array.isArray(answer)) {
    console.log('[normalizeSubmittedAnswer] Unsupported handwriting payload returned unchanged.');
    return { answer, uploadPromise: Promise.resolve('') };
  }

  const rawImageData = typeof answer.imageData === 'string' ? answer.imageData : '';
  const uploadPromise = rawImageData
    ? startAnswerImageUpload({
        roomId: metadata.roomId,
        questionId: metadata.questionId,
        studentId: metadata.studentId,
        imageData: rawImageData,
      })
    : Promise.resolve('');

  const normalizedAnswer = {
    ...answer,
    type: rawImageData || answer.imageUrl ? 'image' : answer.type || 'text',
    imageUrl: answer.imageUrl || '',
    imageData: rawImageData,
    text: answer.text || (rawImageData || answer.imageUrl ? 'Handwritten answer submitted as image.' : ''),
  };

  console.log('[normalizeSubmittedAnswer] Normalized handwriting payload (upload backgrounded).', {
    questionId: metadata.questionId,
    studentId: metadata.studentId,
    hasRawImageData: Boolean(rawImageData),
    usedExistingImageUrl: Boolean(answer.imageUrl),
    finalType: normalizedAnswer.type,
  });

  return { answer: normalizedAnswer, uploadPromise };
}

export function getSubmittedAnswerImage(answer) {
  if (!answer || typeof answer !== 'object' || Array.isArray(answer)) {
    return null;
  }

  return answer.imageUrl || answer.imageData || null;
}

// Build the "You wrote: '…'" preamble shown to the student the instant a
// submission arrives — no DB, no AI, no wait. Fired as the first `opener`
// SSE before any Mongo lookup so the student sees typewriter content within
// a frame of hitting Submit. For handwriting the echoed text would just be
// "[Image answer submitted]", so we swap in a friendlier line.
function buildAnswerEchoOpener(rawAnswer) {
  const preview = formatSubmittedAnswerText(rawAnswer).trim();
  if (!preview) return '';
  if (preview === '[Image answer submitted]') {
    return 'Let me take a look at your handwritten answer.';
  }
  const clipped = preview.length > 140 ? `${preview.slice(0, 140)}…` : preview;
  return `You wrote: "${clipped}" — let me take a look.`;
}

export function formatSubmittedAnswerText(answer) {
  if (Array.isArray(answer)) {
    return answer.map((entry) => String(entry ?? '')).join(' | ');
  }

  if (typeof answer === 'string') {
    return /^data:image\//i.test(answer) ? '[Image answer submitted]' : answer;
  }

  if (answer && typeof answer === 'object') {
    if (typeof answer.text === 'string' && answer.text.trim()) {
      return answer.text;
    }

    if (answer.type === 'image') {
      return '[Image answer submitted]';
    }

    try {
      return JSON.stringify(answer);
    } catch (err) {
      return '[Unsupported answer format]';
    }
  }

  return answer == null ? '' : String(answer);
}

export const downloadAllAnswersCsvReport = async (req, res) => {
  try {
    const { roomId } = req.params;
    const questions = await ClassworkModel.find({ roomId });
    // Flatten all answers for all questions
    const rows = [];
    questions.forEach((q, qIdx) => {
      q.submitted.forEach((s, sIdx) => {
        rows.push({
          'Question No.': qIdx + 1,
          'Question Text': q.question,
          'Format': q.format || q.formatLabel || '',
          'Student ID': s.studentId,
          'Student Name': s.studentName,
          'Answer': formatSubmittedAnswerText(s.answer),
          'Is Correct': s.isCorrect ? 'Yes' : 'No',
          'AI Score': s.aiScore,
          'AI Used': s.aiUsed,
          'Feedback': s.feedback,
          'Correct Answer': Array.isArray(q.correctAnswer)
            ? q.correctAnswer.filter((s) => String(s ?? '').trim()).join(' | ')
            : q.correctAnswer ?? '',
        });
      });
    });
    const fields = [
      'Question No.', 'Question Text', 'Format',
      'Student ID', 'Student Name', 'Answer', 'Is Correct', 'AI Score', 'AI Used', 'Feedback', 'Correct Answer'
    ];
    const parser = new Json2csvParser({ fields });
    const csv = parser.parse(rows);
    res.setHeader('Content-Disposition', `attachment; filename=classwork_detailed_report_${roomId}.csv`);
    res.setHeader('Content-Type', 'text/csv');
    res.status(200).send(csv);
  } catch (err) {
    res.status(500).json({ message: 'Error downloading answers CSV report', error: err.message });
  }
};

// Build the multi-line "Feedback" cell for a parent report from the student's
// LAST attempt on a question. Reads the latest interaction from
// ClassworkAiReportModel (which retains the full part1/part2/part3 arrays even
// after later attempts overwrite ClassworkModel.submitted[].feedback) and,
// when the final attempt was correct, appends the congratulation + advanced
// challenge question. Falls back to the plain hintStream if no AI report
// exists yet (e.g. legacy submissions or aiExpired questions).
function formatLastAttemptFeedback(reportDoc, fallbackFeedback) {
  const interactions = Array.isArray(reportDoc?.interactions)
    ? reportDoc.interactions
    : [];
  const last = interactions[interactions.length - 1];
  if (!last) {
    return String(fallbackFeedback || '').trim();
  }

  const lines = [];
  const part1 = Array.isArray(last.part1) ? last.part1.filter(Boolean) : [];
  const part2 = Array.isArray(last.part2) ? last.part2.filter(Boolean) : [];
  const part3 = Array.isArray(last.part3) ? last.part3.filter(Boolean) : [];

  if (part1.length) {
    lines.push('Part 1:');
    part1.forEach((line) => lines.push(`- ${line}`));
  }
  if (part2.length) {
    if (lines.length) lines.push('');
    lines.push('Part 2:');
    part2.forEach((line) => lines.push(`- ${line}`));
  }
  if (part3.length) {
    if (lines.length) lines.push('');
    lines.push('Part 3:');
    part3.forEach((line) => lines.push(`- ${line}`));
  }

  if (last.correct) {
    const ac = last.advancedChallenge || {};
    const congrats = String(ac.congratulations || '').trim();
    const advQ = String(ac.question || '').trim();
    if (congrats || advQ) {
      if (lines.length) lines.push('');
      if (congrats) lines.push(congrats);
      if (advQ) lines.push(`Advanced Challenge: ${advQ}`);
    }
  }

  if (!lines.length) {
    // No structured parts on the last interaction — fall back to the hint
    // string so the report is never empty.
    return String(last.hintStream || fallbackFeedback || '').trim();
  }

  return lines.join('\n');
}

// Send classwork report to a list of students and their parents (simulated)
export const sendClassworkReportToStudentsAndParents = async (req, res) => {
  try {
    const { roomId, emailIds, message } = req.body;
    // emailIds: array of { studentId, email } — one entry per recipient.
    // Each recipient receives a CSV filtered to only that studentId's rows,
    // so a student/parent never sees other students' answers.
    if (!Array.isArray(emailIds) || !roomId) {
      return res.status(400).json({ message: 'roomId and emailIds[] required' });
    }
    const questions = await ClassworkModel.find({ roomId });

    // Load every AI report for this room in one pass so we can look up the
    // last attempt's structured feedback per (questionId, studentId) without
    // hitting Mongo inside the row-building loop.
    const aiReports = await ClassworkAiReport.find({ roomId }).lean();
    const aiReportByStudentQuestion = new Map();
    for (const rep of aiReports) {
      aiReportByStudentQuestion.set(
        `${String(rep.studentId)}::${String(rep.questionId)}`,
        rep
      );
    }

    const buildRowsForStudent = (studentId) => {
      const rows = [];
      questions.forEach((q, qIdx) => {
        q.submitted.forEach((s) => {
          if (String(s.studentId) !== String(studentId)) return;
          const rep = aiReportByStudentQuestion.get(
            `${String(studentId)}::${String(q.id)}`
          );
          rows.push({
            'Question No.': qIdx + 1,
            'Question Text': q.question,
            'Format': q.format || q.formatLabel || '',
            'Student ID': s.studentId,
            'Student Name': s.studentName,
            'Answer': formatSubmittedAnswerText(s.answer),
            'Is Correct': s.isCorrect ? 'Yes' : 'No',
            'AI Score': s.aiScore,
            'AI Used': s.aiUsed,
            'Feedback': formatLastAttemptFeedback(rep, s.feedback),
            'Correct Answer': Array.isArray(q.correctAnswer)
              ? q.correctAnswer.filter((v) => String(v ?? '').trim()).join(' | ')
              : q.correctAnswer ?? '',
          });
        });
      });
      return rows;
    };

    const fields = [
      'Question No.', 'Question Text', 'Format',
      'Student ID', 'Student Name', 'Answer', 'Is Correct', 'AI Score', 'AI Used', 'Feedback', 'Correct Answer'
    ];
    const parser = new Json2csvParser({ fields });
    const subject = `Classwork Report for Room ${roomId}`;
    const text = `Please find attached the detailed classwork report.\n \b Note \b ${message}`;
    let success = 0;
    let failed = [];
    for (const entry of emailIds) {
      const to = typeof entry === 'string' ? entry : entry?.email;
      const studentId = typeof entry === 'object' ? entry?.studentId : null;
      if (!to || !studentId) {
        failed.push(entry);
        continue;
      }
      try {
        const rows = buildRowsForStudent(studentId);
        const csv = parser.parse(rows);
        const filename = `classwork_report_${roomId}_${studentId}.csv`;
        await sendEmailWithAttachment({ to, subject, text, attachment: csv, filename });
        success++;
      } catch (err) {
        failed.push(to);
      }
    }
    res.status(200).json({ message: 'Reports sent', success, failed });
  } catch (err) {
    res.status(500).json({ message: 'Error sending classwork reports', error: err.message });
  }
};


// Resolve the Session + Classroom for a given roomId (derived from sessionUrl).
// Returns { sessionId, classroomId } or nulls when no Session matches the room.
async function resolveSessionContext(roomId) {
  if (!roomId) return { sessionId: null, classroomId: null };
  try {
    const escaped = roomId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const session = await Session.findOne({
      sessionUrl: { $regex: escaped, $options: 'i' },
    })
      .select('_id classroomId')
      .lean();
    return {
      sessionId: session?._id || null,
      classroomId: session?.classroomId || null,
    };
  } catch (err) {
    console.warn('[Lesson] resolveSessionContext failed:', err.message);
    return { sessionId: null, classroomId: null };
  }
}

// Resolve the teacherId for a room by scanning Session.sessionUrl for the
// room slug and following the classroom pointer. Used by the precompute
// hook in addQuestion (which needs teacher context to load the teacher's
// prompt) — separate from the submit-path resolver so it can run without
// waiting for a Lesson row to exist for staged questions.
export async function resolveTeacherIdForRoom(roomId) {
  if (!roomId) return null;
  try {
    const escapedRoomId = String(roomId).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const session = await Session.findOne({
      sessionUrl: { $regex: escapedRoomId, $options: "i" },
    })
      .select("classroomId")
      .lean();
    if (!session?.classroomId) return null;
    const classroom = await Classroom.findById(session.classroomId)
      .select("teacherId")
      .lean();
    return classroom?.teacherId || null;
  } catch (err) {
    console.warn("[Classwork] resolveTeacherIdForRoom failed:", err?.message || err);
    return null;
  }
}

// Fires a synthetic feedback call after a question is released so Gemini's
// implicit prefix cache is warm before the first real student submission
// arrives. The systemInstruction (standard prompt + teacher prompt + cached
// solution block) is identical across every submission for a question, so
// one warm-up primes the cache for every student that follows.
//
// Silent no-op on any error. Deliberately runs off the release HTTP
// response via setImmediate so it never delays the teacher's release
// action, and skips itself when the standardSolution precompute hasn't
// finished (in that case the systemInstruction prefix isn't stable yet).
const FEEDBACK_WARMUP_ENABLED =
  String(process.env.CLASSWORK_FEEDBACK_WARMUP_DISABLED || '').toLowerCase() !== 'true';

function scheduleFeedbackWarmup(question) {
  if (!FEEDBACK_WARMUP_ENABLED) return;
  if (!question || !question.roomId || !question.id) return;
  if (question.aiAllowed === false) return;
  // Without a cached solution the systemInstruction prefix is unstable, so
  // warming would prime a prefix the real submissions won't reuse.
  if (!question.standardSolution) return;

  setImmediate(async () => {
    try {
      const [sessionIdForUsage, resolvedTeacherId] = await Promise.all([
        resolveSessionIdForRoom(question.roomId, question.lessonName || null),
        resolveTeacherIdForRoom(question.roomId),
      ]);
      const cachedContext = buildCachedContext(question);
      // Use the teacher's reference answer as the synthetic student answer
      // — Gemini returns a quick "correct + congratulations" response with
      // the same systemInstruction prefix a real submission will hit.
      const referenceAnswer = Array.isArray(question.correctAnswer)
        ? question.correctAnswer.find((v) => String(v ?? '').trim()) || 'warm-up'
        : (typeof question.correctAnswer === 'string' && question.correctAnswer.trim())
          ? question.correctAnswer
          : 'warm-up';
      const instructionLanguage =
        await resolveInstructionLanguage(sessionIdForUsage);
      await getClassworkAiFeedback({
        questionText: question.question || '',
        answer: referenceAnswer,
        correctAnswer: question.correctAnswer,
        // Warm-up primes the systemInstruction prefix cache — attach the
        // question image so the primed prefix matches what real submissions
        // will send. (Small extra tokens; buys a per-student latency win.)
        questionImage: question.image || null,
        format: question.format,
        studentName: 'warm-up',
        studentId: null,
        classroomId: question.classroomId || null,
        teacherId: resolvedTeacherId,
        questionId: question.id,
        maxOutputTokens: question.maxOutputTokens,
        sessionId: sessionIdForUsage,
        interactionId: String(new mongoose.Types.ObjectId()),
        previousInteractionId: '',
        // 0 skips the ASK/TELL instruction so the warm-up doesn't bias the
        // prefix toward one parity — both real-student parities can reuse it.
        submissionNumber: 0,
        cachedContext,
        computeStandardSolution: false,
        computeCommonMistake: false,
        instructionLanguage,
      });
      console.log('[Classwork] Feedback warm-up completed', {
        questionId: question.id,
        roomId: question.roomId,
      });
    } catch (err) {
      console.warn(
        '[Classwork] Feedback warm-up failed (non-fatal):',
        err?.message || err,
      );
    }
  });
}

// Fires two background flows so the question-create HTTP response returns
// immediately:
//   1) Eager cache warm — kicks off IMMEDIATELY (no setImmediate wait) so
//      the createPromise is in the registry before the first student can
//      possibly submit. Because systemInstruction is now standard + teacher
//      only, the warm no longer depends on the precomputed solution and can
//      run fully in parallel with (2).
//   2) Standard-solution precompute — writes solution + finalAnswer +
//      opener onto the Classwork doc when Gemini finishes.
// Both are silent no-ops on failure so per-submission feedback keeps
// working on its slower fallback path.
function schedulePrecomputes(newQuestion, { correctAnswer }) {
  // (1) Eager cache warm — starts synchronously, no setImmediate.
  (async () => {
    try {
      const teacherId = await resolveTeacherIdForRoom(newQuestion.roomId);
      if (teacherId && newQuestion.id) {
        await warmClassworkFeedbackCache({
          teacherId,
          questionId: newQuestion.id,
          standardSolution: "",
        });
      }
    } catch (err) {
      // The warmer swallows its own failures; this catch is belt-and-braces.
      console.warn(
        "[Classwork] eager cache warm failed:",
        err?.message || err,
      );
    }
  })();

  // (2) Solution precompute — deferred so the HTTP response ships first.
  setImmediate(async () => {
    try {
      const [sessionId, teacherId] = await Promise.all([
        resolveSessionIdForRoom(newQuestion.roomId, newQuestion.lessonName || null),
        resolveTeacherIdForRoom(newQuestion.roomId),
      ]);

      if (!newQuestion.standardSolution) {
        const { solution, finalAnswer, opener } = await precomputeStandardSolution({
          questionText: newQuestion.question,
          imageSource: newQuestion.image,
          correctAnswer,
          format: newQuestion.format,
          teacherId,
          sessionId,
          maxOutputTokens: newQuestion.maxOutputTokens,
        });
        // solution may be empty (e.g. Gemini returned only opener + finalAnswer
        // on a tricky question) — still persist whatever we got so the
        // instant-opener path lights up even without a solution to cache.
        const update = {};
        if (solution) {
          update.standardSolution = solution;
          update.solutionCapturedAt = new Date();
        }
        if (finalAnswer) update.derivedCorrectAnswer = finalAnswer;
        if (opener) update.aiOpener = opener;
        if (Object.keys(update).length > 0) {
          await ClassworkModel.updateOne(
            { _id: newQuestion._id },
            { $set: update },
          );
        }
      }
    } catch (err) {
      console.error(
        "[Classwork] schedulePrecomputes failed:",
        err?.message || err,
      );
    }
  });
}

// Cheap sessionId lookup used only for AI-usage bucketing on the classwork
// submit path. Prefers the Lesson row (indexed on roomId) because the same
// room may back multiple sessions historically. Falls back to the sessionUrl
// scan (resolveSessionContext) when no Lesson exists yet — that covers
// legacy submits that predate the Lesson model.
async function resolveSessionIdForRoom(roomId, lessonName) {
  if (!roomId) return null;
  try {
    const query = { roomId };
    if (lessonName) query.name = lessonName;
    const lesson = await Lesson.findOne(query)
      .sort({ startedAt: -1 })
      .select('sessionId')
      .lean();
    if (lesson?.sessionId) return lesson.sessionId;
  } catch (err) {
    console.warn('[AiUsage] resolveSessionIdForRoom lesson lookup failed:', err.message);
  }
  const ctx = await resolveSessionContext(roomId);
  return ctx.sessionId;
}

// Start a lesson for a room: adopt any pre-staged classwork (lessonName === "")
// into the new lesson. Classwork tagged with prior lesson names is preserved
// so per-lesson reports (viewAllAnswers, getStudentLessonReport) can still
// render historical data. Also persists a Lesson document so we can track
// the active lesson per room and keep a history for reporting.
export const startLessonForRoom = async (req, res) => {
  try {
    const { roomId } = req.params;
    const { lessonName, previousLessonName, sessionId, classroomId } =
      req.body || {};
    if (!roomId || !lessonName) {
      return res.status(400).json({ message: 'roomId and lessonName are required.' });
    }
    const newName = String(lessonName);

    // Defensive: any lesson still marked active for this room from a prior
    // run gets closed before we open the new one. Keeps the "only one active
    // lesson per room" invariant intact even if a previous end call was lost.
    await Lesson.updateMany(
      { roomId, status: 'active' },
      { $set: { status: 'ended', endedAt: new Date() } }
    );

    // Resolve Session/Classroom from the room when the caller didn't pass them
    // — keeps the API friendly to the existing client which only knows roomId.
    let resolvedSessionId = sessionId || null;
    let resolvedClassroomId = classroomId || null;
    if (!resolvedSessionId || !resolvedClassroomId) {
      const ctx = await resolveSessionContext(roomId);
      resolvedSessionId = resolvedSessionId || ctx.sessionId;
      resolvedClassroomId = resolvedClassroomId || ctx.classroomId;
    }

    const lesson = await Lesson.create({
      name: newName,
      roomId,
      sessionId: resolvedSessionId,
      classroomId: resolvedClassroomId,
      startedAt: new Date(),
      status: 'active',
    });

    // Adopt any pre-staged questions (lessonName === '') into the new lesson.
    // Prior-lesson questions are left untouched so their reports survive.
    const adopted = await ClassworkModel.updateMany(
      { roomId, lessonName: '' },
      { $set: { lessonName: newName } }
    );
    return res.status(200).json({
      message: 'Lesson started.',
      lesson,
      lessonName: newName,
      adoptedStaged: adopted?.modifiedCount ?? 0,
      previousLessonName: previousLessonName || '',
    });
  } catch (err) {
    console.error('startLessonForRoom error:', err);
    res.status(500).json({ message: 'Error starting lesson', error: err.message });
  }
};

// ─── Rolling class-report checkpoints ─────────────────────────────────────
// Every time a student submits an answer, we opportunistically pre-generate
// the class report in the background so end-lesson can reuse a fresh copy
// instead of paying a cold Gemini call. Thresholds keep the checkpoint
// cadence sane: at least MIN_NEW_SUBMISSIONS since the last one AND at
// least MIN_INTERVAL_MS elapsed, and at most one checkpoint per lesson
// in flight at a time (deduped via the map below).
const REPORT_CHECKPOINT_MIN_NEW_SUBMISSIONS = 15;
const REPORT_CHECKPOINT_MIN_INTERVAL_MS = 5 * 60 * 1000;
// At end-lesson, if the last checkpoint is at most this old AND the current
// submission count matches, skip regeneration entirely — the teacher sees
// the pre-generated report immediately in the response.
const REPORT_CHECKPOINT_FRESHNESS_MS = 3 * 60 * 1000;

// Per-lesson state, keyed by lesson _id: { inFlight, lastAt, lastSubs }.
// In-memory only — a process restart just means the first post-restart
// submission after the threshold will trigger a fresh checkpoint, which
// is exactly what we want.
const reportCheckpointState = new Map();

function getCheckpointState(lessonId) {
  const key = String(lessonId);
  let entry = reportCheckpointState.get(key);
  if (!entry) {
    entry = { inFlight: false, lastAt: 0, lastSubs: -1 };
    reportCheckpointState.set(key, entry);
  }
  return entry;
}

// Fires a background class-report generation for the active lesson in this
// room, but only when enough time and submissions have accumulated since
// the last checkpoint. Silent no-op on any failure.
function maybeScheduleReportCheckpoint({ roomId, lessonName }) {
  if (!roomId) return;
  setImmediate(async () => {
    try {
      const lesson = await Lesson.findOne({ roomId, status: 'active' })
        .sort({ startedAt: -1 });
      if (!lesson) return;
      // The submit path may have a different lessonName than what Lesson
      // has if the teacher renamed mid-flight — but the Lesson row wins
      // for report scoping, so ignore the passed lessonName here.
      const state = getCheckpointState(lesson._id);
      if (state.inFlight) return;

      const currentSubs = await ClassworkModel.aggregate([
        { $match: { roomId, lessonName: lesson.name } },
        { $project: { subs: { $size: { $ifNull: ['$submitted', []] } } } },
        { $group: { _id: null, total: { $sum: '$subs' } } },
      ]);
      const submissionCount = currentSubs?.[0]?.total || 0;
      const now = Date.now();
      const newSubs = state.lastSubs < 0
        ? submissionCount
        : submissionCount - state.lastSubs;

      if (newSubs < REPORT_CHECKPOINT_MIN_NEW_SUBMISSIONS) return;
      if (now - state.lastAt < REPORT_CHECKPOINT_MIN_INTERVAL_MS) return;

      state.inFlight = true;
      try {
        console.log('[ClassReport] Rolling checkpoint firing', {
          lessonId: String(lesson._id),
          submissionCount,
          newSubsSinceLast: newSubs,
        });
        await generateAndStoreClassReport(lesson);
        state.lastAt = Date.now();
        state.lastSubs = submissionCount;
      } finally {
        state.inFlight = false;
      }
    } catch (err) {
      console.warn(
        '[ClassReport] Rolling checkpoint failed (non-fatal):',
        err?.message || err,
      );
    }
  });
}

// End the active lesson in a room. Marks the Lesson row ended and clears
// the staged classwork buffer (lessonName === '') so the next session starts
// with an empty tray. Classwork already tagged with this lesson's name is
// preserved for reporting.
export const endLessonForRoom = async (req, res) => {
  try {
    const { roomId } = req.params;
    if (!roomId) {
      return res.status(400).json({ message: 'roomId is required.' });
    }
    const ended = await Lesson.findOneAndUpdate(
      { roomId, status: 'active' },
      { $set: { status: 'ended', endedAt: new Date() } },
      { new: true, sort: { startedAt: -1 } }
    );
    const clearedStaged = await ClassworkModel.deleteMany({
      roomId,
      lessonName: '',
    });

    let reusedCheckpoint = false;
    if (ended) {
      // If the rolling-checkpoint pipeline pre-generated a report that's
      // still fresh AND covers every current submission, skip the cold
      // end-lesson regen — teacher already has the up-to-date report on
      // the `lesson` field of this response.
      const cr = ended.classReport;
      const generatedAt = cr?.generatedAt ? new Date(cr.generatedAt).getTime() : 0;
      const isFreshByTime =
        generatedAt > 0 &&
        Date.now() - generatedAt <= REPORT_CHECKPOINT_FRESHNESS_MS;
      let submissionCountMatches = false;
      if (isFreshByTime) {
        try {
          const currentSubs = await ClassworkModel.aggregate([
            { $match: { roomId: ended.roomId, lessonName: ended.name } },
            {
              $project: {
                subs: { $size: { $ifNull: ['$submitted', []] } },
              },
            },
            { $group: { _id: null, total: { $sum: '$subs' } } },
          ]);
          const submissionCount = currentSubs?.[0]?.total || 0;
          const state = getCheckpointState(ended._id);
          submissionCountMatches = state.lastSubs === submissionCount;
        } catch (err) {
          console.warn(
            '[endLessonForRoom] freshness submission count check failed:',
            err?.message || err,
          );
        }
      }

      if (isFreshByTime && submissionCountMatches) {
        reusedCheckpoint = true;
        console.log(
          '[endLessonForRoom] Reusing fresh checkpoint — skipping regeneration',
          { lessonId: String(ended._id), generatedAt: cr.generatedAt },
        );
      } else {
        // Fire-and-forget. If this errors (Gemini 503, retry exhaustion,
        // server restart mid-flight) the lesson is left with an empty
        // classReport — but the read-side self-heal
        // (scheduleMissingReportBackfills) will retry the next time a
        // teacher or student opens the report, so the failure is not
        // permanent. Logs stay loud enough to grep for the lesson id.
        generateAndStoreClassReport(ended).catch((err) => {
          console.error(
            `[endLessonForRoom] background class report failed for lesson=${String(ended._id)} name="${ended.name}" roomId=${ended.roomId}. Will retry on next report read.`,
            err?.message || err,
          );
        });
      }
    }

    return res.status(200).json({
      message: ended ? 'Lesson ended.' : 'No active lesson found; staged buffer cleared.',
      lesson: ended,
      clearedStaged: clearedStaged?.deletedCount ?? 0,
      reusedCheckpoint,
    });
  } catch (err) {
    console.error('endLessonForRoom error:', err);
    res.status(500).json({ message: 'Error ending lesson', error: err.message });
  }
};

// Rename the active lesson in a room. Updates all classwork tagged with the
// previous lesson name so reports/filters still resolve, and renames the
// active Lesson document.
export const renameLessonForRoom = async (req, res) => {
  try {
    const { roomId } = req.params;
    const { from, to } = req.body || {};
    if (!roomId || !to) {
      return res.status(400).json({ message: 'roomId and `to` are required.' });
    }
    const trimmedTo = String(to).trim();
    if (!trimmedTo) {
      return res.status(400).json({ message: '`to` cannot be empty.' });
    }
    const fromName = typeof from === 'string' ? from : '';
    const updated = await ClassworkModel.updateMany(
      { roomId, lessonName: fromName },
      { $set: { lessonName: trimmedTo } }
    );
    const renamedLesson = await Lesson.findOneAndUpdate(
      { roomId, status: 'active' },
      { $set: { name: trimmedTo } },
      { new: true, sort: { startedAt: -1 } }
    );
    return res.status(200).json({
      message: 'Lesson renamed.',
      from: fromName,
      to: trimmedTo,
      updated: updated?.modifiedCount ?? 0,
      lesson: renamedLesson,
    });
  } catch (err) {
    console.error('renameLessonForRoom error:', err);
    res.status(500).json({ message: 'Error renaming lesson', error: err.message });
  }
};

// Return the currently-active Lesson for a room, if any. Useful for the
// React side to check whether students can join (item 3 in the spec).
export const getActiveLessonForRoom = async (req, res) => {
  try {
    const { roomId } = req.params;
    if (!roomId) {
      return res.status(400).json({ message: 'roomId is required.' });
    }
    const lesson = await Lesson.findOne({ roomId, status: 'active' }).sort({
      startedAt: -1,
    });
    return res.status(200).json({ lesson });
  } catch (err) {
    console.error('getActiveLessonForRoom error:', err);
    res.status(500).json({ message: 'Error fetching active lesson', error: err.message });
  }
};

// Bulk-reassign Classwork rows from one lessonName to another. Recovery
// tool for the historical case where Classwork.lessonName drifted away
// from any Lesson.name (e.g. client stamped "goldy" while the active
// Lesson.name was auto-generated "2026-08-31 19:34").
//
// Accepts either a single mapping `{ from, to }` or a batch
// `{ mappings: [{ from, to }, ...] }`. Both shapes queue the touched
// destination Lesson docs for report regeneration so the teacher's next
// report fetch has the summary ready. If no Lesson doc exists under a
// given `to`, the reassignment still succeeds but no regen fires — the
// caller should either create the Lesson doc first or use the
// sync-orphan-lessons endpoint below.
export const reassignClassworkLesson = async (req, res) => {
  try {
    const { roomId } = req.params;
    if (!roomId) {
      return res.status(400).json({ message: 'roomId is required.' });
    }
    const body = req.body || {};
    const rawMappings = Array.isArray(body.mappings)
      ? body.mappings
      : body.from !== undefined && body.to !== undefined
        ? [{ from: body.from, to: body.to }]
        : [];
    if (rawMappings.length === 0) {
      return res.status(400).json({
        message:
          'Provide either { from, to } or { mappings: [{ from, to }, ...] }.',
      });
    }
    // Validate every entry up front so a bad row doesn't leave the batch
    // half-applied. Empty `from` is allowed (targets staged classwork);
    // `to` must be a non-empty string.
    const normalized = [];
    for (const m of rawMappings) {
      if (!m || typeof m.from !== 'string' || typeof m.to !== 'string') {
        return res.status(400).json({
          message:
            'Each mapping must be { from: string, to: string } — `from` may be empty, `to` must not.',
        });
      }
      const toName = m.to.trim();
      if (!toName) {
        return res.status(400).json({ message: '`to` cannot be empty.' });
      }
      normalized.push({ from: m.from, to: toName });
    }

    const results = [];
    const queuedLessonIds = new Set();
    for (const { from, to } of normalized) {
      const result = await ClassworkModel.updateMany(
        { roomId, lessonName: from },
        { $set: { lessonName: to } },
      );
      results.push({
        from,
        to,
        matched: result?.matchedCount ?? 0,
        modified: result?.modifiedCount ?? 0,
      });
      if ((result?.modifiedCount ?? 0) > 0) {
        const destLesson = await Lesson.findOne({ roomId, name: to }).sort({
          startedAt: -1,
        });
        if (destLesson && !queuedLessonIds.has(String(destLesson._id))) {
          queuedLessonIds.add(String(destLesson._id));
          generateAndStoreClassReport(destLesson).catch((err) => {
            console.error(
              `[reassignClassworkLesson] post-reassign regen failed for lesson ${destLesson._id} (${destLesson.name}):`,
              err?.message || err,
            );
          });
        }
      }
    }

    const totalModified = results.reduce((n, r) => n + r.modified, 0);
    return res.status(200).json({
      message: `Reassigned ${totalModified} classwork row(s) across ${results.length} mapping(s).`,
      results,
      queuedLessonIds: Array.from(queuedLessonIds),
    });
  } catch (err) {
    console.error('reassignClassworkLesson error:', err);
    res.status(500).json({ message: 'Error reassigning classwork', error: err.message });
  }
};

// One-shot recovery: any Classwork.lessonName that has NO matching Lesson
// doc for this room gets its own Lesson doc created (status='ended',
// endedAt=now), and each of those new Lessons is immediately queued for
// report generation. This is the "fix all my orphan classwork in one
// call" endpoint — handy when many stale names (goldy, mandeep, …)
// accumulated before the addQuestion enforcement landed.
//
// Existing Lessons are left alone. Empty lessonName (staged classwork) is
// skipped — those aren't lessons, they're drafts waiting for a real
// start-lesson.
export const syncOrphanLessons = async (req, res) => {
  try {
    const { roomId } = req.params;
    if (!roomId) {
      return res.status(400).json({ message: 'roomId is required.' });
    }

    const [distinctNames, existingLessons] = await Promise.all([
      ClassworkModel.distinct('lessonName', { roomId }),
      Lesson.find({ roomId }).select('name').lean(),
    ]);

    const existingSet = new Set(
      existingLessons.map((l) => String(l.name || '').trim()).filter(Boolean),
    );
    const orphanNames = distinctNames
      .map((n) => String(n || '').trim())
      .filter((n) => n && !existingSet.has(n));

    if (orphanNames.length === 0) {
      return res.status(200).json({
        message: 'No orphan lesson names found — every Classwork.lessonName has a matching Lesson doc.',
        created: [],
        queuedLessonIds: [],
      });
    }

    // Resolve Session/Classroom for this room so the synthesised Lesson
    // docs carry the same linkage the normal start-lesson flow does —
    // otherwise class-report generation can't find the classroom/teacher.
    const ctx = await resolveSessionContext(roomId);

    const created = [];
    const queuedLessonIds = [];
    for (const name of orphanNames) {
      const lesson = await Lesson.create({
        name,
        roomId,
        sessionId: ctx?.sessionId || null,
        classroomId: ctx?.classroomId || null,
        startedAt: new Date(),
        endedAt: new Date(),
        status: 'ended',
      });
      created.push({ lessonId: String(lesson._id), name });
      queuedLessonIds.push(String(lesson._id));
      generateAndStoreClassReport(lesson).catch((err) => {
        console.error(
          `[syncOrphanLessons] post-create regen failed for lesson ${lesson._id} (${name}):`,
          err?.message || err,
        );
      });
    }

    return res.status(200).json({
      message: `Created ${created.length} Lesson doc(s) for orphan classwork names and queued their reports.`,
      created,
      queuedLessonIds,
    });
  } catch (err) {
    console.error('syncOrphanLessons error:', err);
    res.status(500).json({ message: 'Error syncing orphan lessons', error: err.message });
  }
};

// Gather a lesson's classwork + teacherId, run the AI summary, and persist
// the result onto the Lesson document. Used both by the end-lesson hook
// (fire-and-forget) and by the manual regenerate endpoint. Throws on
// terminal failure so callers can log/respond appropriately.
async function generateAndStoreClassReport(lessonDoc) {
  if (!lessonDoc) return null;
  const normalizedLessonName = String(lessonDoc.name || '').trim();
  // Match on trimmed lessonName so legacy rows that were saved with stray
  // whitespace (before ClassworkModel got `trim: true`) still join to the
  // Lesson doc. Anchored regex keeps the match exact — no partial hits.
  const escapedLessonName = normalizedLessonName.replace(
    /[.*+?^${}()|[\]\\]/g,
    '\\$&',
  );
  let lessonQuestions = normalizedLessonName
    ? await ClassworkModel.find({
        roomId: lessonDoc.roomId,
        lessonName: { $regex: `^\\s*${escapedLessonName}\\s*$` },
      }).lean()
    : [];

  let recoveredFromLessonName = null;

  // Name-based join failed (Lesson.name and Classwork.lessonName drifted, or
  // the lesson was created via the orphan-sync path with an empty name).
  // Recover by picking the classwork bucket for this roomId that has ANY
  // submissions inside the lesson's active window. If exactly one such
  // bucket exists, use it and log the recovery so admins can see the drift.
  if (lessonQuestions.length === 0 && lessonDoc.roomId) {
    const buckets = await ClassworkModel.aggregate([
      { $match: { roomId: lessonDoc.roomId } },
      {
        $addFields: {
          submissionsInWindow: {
            $size: {
              $filter: {
                input: { $ifNull: ['$submitted', []] },
                as: 's',
                cond: {
                  $and: [
                    { $ne: ['$$s.submittedAt', null] },
                    lessonDoc.startedAt
                      ? { $gte: ['$$s.submittedAt', lessonDoc.startedAt] }
                      : { $literal: true },
                    lessonDoc.endedAt
                      ? { $lte: ['$$s.submittedAt', lessonDoc.endedAt] }
                      : { $literal: true },
                  ],
                },
              },
            },
          },
        },
      },
      {
        $group: {
          _id: '$lessonName',
          questionCount: { $sum: 1 },
          windowSubmissions: { $sum: '$submissionsInWindow' },
          totalSubmissions: {
            $sum: { $size: { $ifNull: ['$submitted', []] } },
          },
        },
      },
      { $sort: { windowSubmissions: -1, totalSubmissions: -1 } },
    ]);

    const eligible = buckets.filter((b) => (b.windowSubmissions || 0) > 0);
    if (eligible.length === 1) {
      recoveredFromLessonName = eligible[0]._id;
    } else if (
      eligible.length === 0 &&
      buckets.length === 1 &&
      (buckets[0].totalSubmissions || 0) > 0
    ) {
      // No window info (missing startedAt/endedAt) but exactly one bucket
      // for the room — safe to assume it belongs to this lesson.
      recoveredFromLessonName = buckets[0]._id;
    }

    if (recoveredFromLessonName != null) {
      console.warn(
        `[ClassReport] lesson.name="${lessonDoc.name}" did not match any Classwork.lessonName; ` +
          `recovering with lessonName=${JSON.stringify(recoveredFromLessonName)} for lesson=${lessonDoc._id}`,
      );
      lessonQuestions = await ClassworkModel.find({
        roomId: lessonDoc.roomId,
        lessonName: recoveredFromLessonName,
      }).lean();
    }
  }

  const submissionCount = lessonQuestions.reduce(
    (n, q) => n + (Array.isArray(q.submitted) ? q.submitted.length : 0),
    0,
  );
  console.log(
    `[ClassReport] lesson=${lessonDoc._id} name="${lessonDoc.name}" questions=${lessonQuestions.length} submissions=${submissionCount}` +
      (recoveredFromLessonName != null
        ? ` (via name-drift recovery -> "${recoveredFromLessonName}")`
        : ''),
  );

  // If we recovered a lessonName, backfill Lesson.name so future runs hit
  // the fast path and admin views show the same title the students saw.
  if (recoveredFromLessonName && normalizedLessonName !== String(recoveredFromLessonName)) {
    try {
      await Lesson.updateOne(
        { _id: lessonDoc._id },
        { $set: { name: String(recoveredFromLessonName) } },
      );
      lessonDoc.name = String(recoveredFromLessonName);
    } catch (err) {
      console.warn(
        `[ClassReport] failed to backfill lesson.name after recovery for lesson=${lessonDoc._id}:`,
        err?.message || err,
      );
    }
  }

  // When the join returns 0 questions or 0 submissions, dump the actual
  // distinct (lessonName, submissionCount) pairs on Classwork for this room
  // — the mismatch (or genuine absence of submissions) becomes visible
  // in the log without having to shell into Mongo.
  if (lessonQuestions.length === 0 || submissionCount === 0) {
    try {
      const diagnostic = await ClassworkModel.aggregate([
        { $match: { roomId: lessonDoc.roomId } },
        {
          $group: {
            _id: '$lessonName',
            questionCount: { $sum: 1 },
            submissionCount: {
              $sum: { $size: { $ifNull: ['$submitted', []] } },
            },
          },
        },
        { $sort: { submissionCount: -1, questionCount: -1 } },
      ]);
      const pretty = diagnostic
        .map(
          (row) =>
            `  · lessonName=${JSON.stringify(row._id)} questions=${row.questionCount} submissions=${row.submissionCount}`,
        )
        .join('\n');
      console.warn(
        `[ClassReport] no-submissions diagnostic for lesson="${lessonDoc.name}" roomId=${lessonDoc.roomId}:\n${pretty || '  · no classwork rows for this room'}`,
      );
    } catch (err) {
      console.warn(
        '[ClassReport] failed to run no-submissions diagnostic:',
        err?.message || err,
      );
    }
  }

  const classroomDoc = lessonDoc.classroomId
    ? await Classroom.findById(lessonDoc.classroomId)
        .select('teacherId studentIds scope')
        .lean()
    : null;
  const teacherId = classroomDoc?.teacherId || null;
  const studentCount = Array.isArray(classroomDoc?.studentIds)
    ? classroomDoc.studentIds.length
    : 0;
  // Instruction language is a session-level knob, not a classroom one, so
  // pull it off the Session doc that owns this lesson.
  const sessionDoc = lessonDoc.sessionId
    ? await Session.findById(lessonDoc.sessionId)
        .select('instructionLanguage')
        .lean()
    : null;

  const classReport = await generateClassReportSummary({
    lessonName: lessonDoc.name,
    questions: lessonQuestions,
    teacherId,
    studentCount,
    scope: classroomDoc?.scope || null,
    instructionLanguage: sessionDoc?.instructionLanguage || 'English',
    sessionId: lessonDoc.sessionId,
  });

  if (!classReport) {
    console.warn(
      `[ClassReport] generation returned null for lesson=${lessonDoc._id} (no submissions or empty AI response).`,
    );
    return null;
  }

  // Use updateOne with $set rather than doc.save() so the new nested
  // subdocument arrays (studentDifficulties etc.) write through cleanly
  // regardless of any in-memory path-tracking state on the loaded doc.
  await Lesson.updateOne(
    { _id: lessonDoc._id },
    { $set: { classReport } },
  );
  console.log(
    `[ClassReport] stored for lesson=${lessonDoc._id}: ` +
      `${classReport.studentDifficulties.length} difficulties, ` +
      `${classReport.nextLessonStrategy.length} strategies, ` +
      `${classReport.targetedHomework.length} homework items`,
  );
  return classReport;
}

// In-memory dedup set: lesson IDs currently being (re)generated by the
// on-read self-healing path. Prevents the same lesson from being fired at
// Gemini multiple times per second when a teacher rapidly refreshes the
// modal or many students open their reports concurrently.
const inFlightBackfills = new Set();

// Self-healing hook: any lesson whose classReport.generatedAt is null gets a
// background generateAndStoreClassReport call. The read that triggered this
// returns the current (empty) state; the next read a few seconds later picks
// up the completed report. Silent no-op on failure so the read path stays
// fast.
//
// Applies to BOTH ended and active lessons: teachers want to see the class
// summary while a lesson is still running, not only after they hang up.
// The rolling checkpoint (maybeScheduleReportCheckpoint) still handles
// high-cadence mid-lesson regen; this path fills the gap for lessons that
// have submissions but haven't crossed the checkpoint threshold yet.
function scheduleMissingReportBackfills(lessonDocs) {
  if (!Array.isArray(lessonDocs)) return;
  for (const l of lessonDocs) {
    if (!l) continue;
    if (l.status !== 'ended' && l.status !== 'active') continue;
    if (l.classReport && l.classReport.generatedAt) continue;
    const key = String(l._id);
    if (inFlightBackfills.has(key)) continue;
    inFlightBackfills.add(key);
    console.log(
      `[ClassReport] backfill scheduled for ${l.status} lesson=${key} (roomId=${l.roomId}, name="${l.name}")`,
    );
    // Reload the full lesson doc — the callers hand us lean subsets.
    Lesson.findById(l._id)
      .then((full) => {
        if (!full) return null;
        return generateAndStoreClassReport(full);
      })
      .catch((err) => {
        console.error(
          `[ClassReport] backfill failed for lesson=${key} — will retry on next report read.`,
          err?.message || err,
        );
      })
      .finally(() => {
        inFlightBackfills.delete(key);
      });
  }
}

// Manual regenerate endpoint. POST /api/classwork/class-report/:roomId/regenerate
// Body may include { lessonName } to retry a single lesson; otherwise every
// lesson (active or ended) in the room whose classReport is empty is retried.
// Each retry runs in the background — the response returns immediately with
// the list of lessons that were queued.
export const regenerateClassReportForRoom = async (req, res) => {
  try {
    const { roomId } = req.params;
    if (!roomId) {
      return res.status(400).json({ message: 'roomId is required.' });
    }
    const { lessonName } = req.body || {};
    const trimmedLessonName =
      lessonName && typeof lessonName === 'string' ? lessonName.trim() : '';

    // Include active lessons too — teachers want to force a fresh summary
    // mid-lesson without having to end the call first.
    let lessons;
    if (trimmedLessonName) {
      // Accept the passed name as EITHER Lesson.name OR
      // Classwork.lessonName. Teachers see the classwork's lessonName
      // label on their UI, not the Lesson doc's timestamped .name, so
      // typing "testreport" here has to match either side. When only the
      // classwork side matches (name drift), we resolve the owning Lesson
      // by picking the one whose active window contains those submissions.
      const nameMatched = await Lesson.find({
        roomId,
        name: trimmedLessonName,
      }).sort({ endedAt: -1, startedAt: -1 });

      if (nameMatched.length > 0) {
        lessons = nameMatched;
      } else {
        const classworkRows = await ClassworkModel.find({
          roomId,
          lessonName: trimmedLessonName,
        })
          .select('submitted')
          .lean();

        const submissionTimes = [];
        for (const q of classworkRows) {
          for (const s of q.submitted || []) {
            if (!s.submittedAt) continue;
            const t = new Date(s.submittedAt).getTime();
            if (!Number.isNaN(t)) submissionTimes.push(t);
          }
        }

        if (submissionTimes.length === 0) {
          // Classwork exists but no submissions → no window to match on.
          // Fall back to *every* lesson in the room whose report is empty.
          lessons = await Lesson.find({ roomId }).sort({
            endedAt: -1,
            startedAt: -1,
          });
        } else {
          const minT = Math.min(...submissionTimes);
          const maxT = Math.max(...submissionTimes);
          lessons = await Lesson.find({
            roomId,
            startedAt: { $lte: new Date(maxT) },
            $or: [
              { endedAt: null },
              { endedAt: { $gte: new Date(minT) } },
            ],
          }).sort({ endedAt: -1, startedAt: -1 });
          if (lessons.length === 0) {
            // Nothing matched the window either — surface the miss so the
            // teacher isn't left staring at a silent no-op.
            return res.status(404).json({
              message: `No lesson found for lessonName="${trimmedLessonName}" in room ${roomId} (classwork exists but no Lesson doc contains its submission window).`,
              queued: [],
            });
          }
        }
      }
    } else {
      lessons = await Lesson.find({ roomId }).sort({
        endedAt: -1,
        startedAt: -1,
      });
    }

    const queued = [];
    for (const lesson of lessons) {
      const cr = lesson.classReport;
      const alreadyGenerated =
        cr &&
        ((Array.isArray(cr.studentDifficulties) && cr.studentDifficulties.length > 0) ||
          (Array.isArray(cr.nextLessonStrategy) && cr.nextLessonStrategy.length > 0) ||
          (Array.isArray(cr.targetedHomework) && cr.targetedHomework.length > 0));
      if (!trimmedLessonName && alreadyGenerated) {
        // Already has a report — skip unless explicitly named.
        continue;
      }
      queued.push({
        lessonId: lesson._id,
        name: lesson.name,
        endedAt: lesson.endedAt,
      });
      generateAndStoreClassReport(lesson).catch((err) => {
        console.error(
          `[regenerateClassReportForRoom] failed for lesson ${lesson._id} (${lesson.name}):`,
          err,
        );
      });
    }

    return res.status(202).json({
      message:
        queued.length === 0
          ? 'No lessons needed regeneration.'
          : `Queued ${queued.length} lesson(s) for regeneration.`,
      queued,
    });
  } catch (err) {
    console.error('regenerateClassReportForRoom error:', err);
    res.status(500).json({ message: 'Error queuing regeneration', error: err.message });
  }
};

// Returns the lesson-level "Class Report" summaries for a room, newest first.
// Each lesson item carries the AI-generated classReport (summary/generatedAt/
// model), the lesson name, and endedAt. The React SessionReportModal calls
// this endpoint to show the class summary by default, before the teacher
// picks a specific student.
export const getClassReportForRoom = async (req, res) => {
  try {
    const { roomId } = req.params;
    if (!roomId) {
      return res.status(400).json({ message: 'roomId is required.' });
    }
    const lessons = await Lesson.find({ roomId })
      .sort({ endedAt: -1, startedAt: -1 })
      .select('_id name roomId status startedAt endedAt classReport')
      .lean();

    // Self-heal: any lesson (active or ended) missing a class report gets a
    // background regen. The response returns immediately with the current
    // state; the next visit picks up the completed report.
    scheduleMissingReportBackfills(lessons);

    return res.status(200).json({
      lessons: lessons.map((l) => ({
        name: l.name,
        status: l.status,
        startedAt: l.startedAt,
        endedAt: l.endedAt,
        classReport: l.classReport || null,
      })),
    });
  } catch (err) {
    console.error('getClassReportForRoom error:', err);
    res.status(500).json({ message: 'Error fetching class report', error: err.message });
  }
};

// Per-student lesson report. Returns every lesson for the given room with
// only the requesting student's submission attached to each question — so a
// student can see their own answers/AI feedback without exposing peers.
// Mirrors the per-lesson shape the React modal already understands; the
// class-level summary, range queries, and other students' answers are
// intentionally omitted (spec: "no class general report, no range-of-days
// report").
export const getStudentLessonReport = async (req, res) => {
  try {
    const { roomId, studentId } = req.params;
    if (!roomId || !studentId) {
      return res
        .status(400)
        .json({ message: 'roomId and studentId are required.' });
    }

    // Scope check — this endpoint is behind auth_token, so req.user is
    // always set. Only the student themselves, their linked parent, the
    // teacher of the classroom this room belongs to, or an admin may read
    // the per-student lesson report. Returns 403 otherwise.
    const requester = req.user;
    if (!requester?._id) {
      return res.status(401).json({ message: 'Authentication required.' });
    }
    const requesterId = String(requester._id);
    let allowed = false;
    if (requester.isAdmin) {
      allowed = true;
    } else if (requesterId === String(studentId)) {
      // Student reading their own report.
      allowed = true;
    } else {
      // Parent reading their child's report — User.parentId on the student
      // points at the parent User.
      const student = await User.findById(studentId).select('parentId').lean();
      if (
        student?.parentId &&
        String(student.parentId) === requesterId
      ) {
        allowed = true;
      } else {
        // Teacher reading one of their classroom's student reports.
        const teacherIdForRoom = await resolveTeacherIdForRoom(roomId).catch(() => null);
        if (teacherIdForRoom && String(teacherIdForRoom) === requesterId) {
          allowed = true;
        }
      }
    }
    if (!allowed) {
      return res.status(403).json({
        message: 'You are not permitted to view this student report.',
      });
    }

    const lessons = await Lesson.find({ roomId })
      .sort({ startedAt: 1 })
      .select('_id name roomId status startedAt endedAt classReport')
      .lean();

    // Self-heal: any ended lesson missing a class report gets a background
    // regen. The current response still returns the null classReport, but
    // the next student visit will see the populated one.
    scheduleMissingReportBackfills(lessons);

    // Pull every question in the room once; we'll bucket by lessonName below.
    const questions = await ClassworkModel.find({ roomId }).lean();

    // Index the student's AI-report rows so per-question AI history (Part 3,
    // interaction trail) is available the same way the teacher report uses it.
    const aiReports = await ClassworkAiReport.find({ roomId, studentId }).lean();
    const reportIndex = new Map();
    aiReports.forEach((r) => {
      reportIndex.set(String(r.questionId), r);
    });

    const projectQuestion = (q) => {
      const submission = (q.submitted || []).find(
        (s) => String(s.studentId) === String(studentId)
      );
      const aiReport = reportIndex.get(String(q.id)) || null;
      return {
        id: q.id,
        _id: q._id,
        label: q.label,
        title: q.title,
        question: q.question,
        image: q.image || '',
        format: q.format || q.formatLabel || '',
        correctAnswer: q.correctAnswer,
        lessonName: q.lessonName || '',
        submission: submission
          ? {
              answer: formatSubmittedAnswerText(submission.answer),
              answerImage: getSubmittedAnswerImage(submission.answer),
              isCorrect: Boolean(submission.isCorrect),
              feedback: submission.feedback || '',
              submittedAt: submission.submittedAt || null,
            }
          : null,
        // Student is viewing their own report — surface their own submitted
        // answer per attempt so the "You answered" line renders instead of "—".
        aiReport: aiReport ? projectAiReport(aiReport, { includeStudentAnswer: true }) : null,
      };
    };

    // Group questions by lessonName so we can emit one report block per lesson.
    // Track the raw classwork rows too so we can do drift-recovery below —
    // when Lesson.name and Classwork.lessonName have gone out of sync we need
    // to fall back to a time-window match, not just the string key.
    const byLessonName = new Map();
    const rawByLessonName = new Map();
    questions.forEach((q) => {
      const key = q.lessonName || '';
      if (!key) return; // staged drafts (no lesson yet) are skipped
      if (!byLessonName.has(key)) byLessonName.set(key, []);
      if (!rawByLessonName.has(key)) rawByLessonName.set(key, []);
      byLessonName.get(key).push(projectQuestion(q));
      rawByLessonName.get(key).push(q);
    });

    // Drift recovery: if Lesson.name doesn't match any Classwork.lessonName
    // bucket, find the bucket whose submissions fall inside [startedAt,
    // endedAt] for THIS lesson. Same approach as generateAndStoreClassReport.
    // Without this, name drift silently hides the lesson on the student UI
    // (the frontend filter drops rows with an empty questions array).
    const recoverBucket = (lesson) => {
      const started = lesson.startedAt
        ? new Date(lesson.startedAt).getTime()
        : null;
      const ended = lesson.endedAt
        ? new Date(lesson.endedAt).getTime()
        : null;
      const eligible = [];
      for (const [key, rows] of rawByLessonName.entries()) {
        let windowSubs = 0;
        let totalSubs = 0;
        for (const q of rows) {
          for (const s of q.submitted || []) {
            totalSubs += 1;
            if (!s.submittedAt) continue;
            const t = new Date(s.submittedAt).getTime();
            if (Number.isNaN(t)) continue;
            if (started != null && t < started) continue;
            if (ended != null && t > ended) continue;
            windowSubs += 1;
          }
        }
        if (windowSubs > 0) eligible.push({ key, windowSubs, totalSubs });
      }
      eligible.sort((a, b) => b.windowSubs - a.windowSubs);
      if (eligible.length === 1) return eligible[0].key;
      // Fallback: single-bucket room with no window info (missing
      // startedAt/endedAt) — safe to attribute to this lesson.
      if (
        eligible.length === 0 &&
        rawByLessonName.size === 1 &&
        started == null &&
        ended == null
      ) {
        return rawByLessonName.keys().next().value;
      }
      return null;
    };

    const data = lessons.map((l) => {
      let qs = byLessonName.get(l.name) || [];
      if (qs.length === 0) {
        const recoveredKey = recoverBucket(l);
        if (recoveredKey != null) qs = byLessonName.get(recoveredKey) || [];
      }
      return {
        name: l.name,
        status: l.status,
        startedAt: l.startedAt,
        endedAt: l.endedAt,
        // Lesson-level AI summary. Null unless generation actually ran and
        // stamped generatedAt — otherwise Mongoose returns the default empty
        // subdoc, which the student UI should treat as "not generated yet".
        classReport:
          l.classReport && l.classReport.generatedAt
            ? {
                studentDifficulties: Array.isArray(l.classReport.studentDifficulties)
                  ? l.classReport.studentDifficulties
                  : [],
                nextLessonStrategy: Array.isArray(l.classReport.nextLessonStrategy)
                  ? l.classReport.nextLessonStrategy
                  : [],
                targetedHomework: Array.isArray(l.classReport.targetedHomework)
                  ? l.classReport.targetedHomework
                  : [],
                generatedAt: l.classReport.generatedAt,
                model: l.classReport.model || '',
              }
            : null,
        questions: qs,
      };
    });

    return res.status(200).json({ lessons: data });
  } catch (err) {
    console.error('getStudentLessonReport error:', err);
    res
      .status(500)
      .json({ message: 'Error fetching student lesson report', error: err.message });
  }
};

export const clearAllClasswork = async (req, res) => {
  try {
    const [questions, reports] = await Promise.all([
      ClassworkModel.deleteMany({}),
      ClassworkAiReport.deleteMany({}),
    ]);
    res.status(200).json({
      message: 'All classwork cleared.',
      deletedQuestions: questions.deletedCount ?? 0,
      deletedAiReports: reports.deletedCount ?? 0,
    });
  } catch (err) {
    res.status(500).json({ message: 'Error clearing classwork', error: err.message });
  }
};
// Add a question (teacher side)
export const addQuestion = async (req, res) => {
  try {
    const question  = JSON.parse(req.body.question);
    const roomId = req.body.roomId;
    const resolvedAiAllowed = question?.aiAllowed !== false;
    const resolvedAiExpiryTime = question?.aiExpiryTime ?? question?.expiryTime;
    console.log('[AddQuestion] Incoming payload:', {
      id: question?.id,
      roomId,
      expiryTime: question?.expiryTime,
      aiAllowed: resolvedAiAllowed,
      aiExpiryTime: resolvedAiExpiryTime,
      receivedAt: new Date().toISOString()
    });
    if (question && question.expiryTime !== undefined) {
      if (!isValidExpirySeconds(question.expiryTime)) {
        console.warn('[AddQuestion] Invalid expiryTime:', question.expiryTime);
        return res.status(400).json({ message: 'Invalid expiryTime. It must be a positive number of seconds.' });
      }
      console.log('[AddQuestion] Expiry provided by client:', {
        questionId: question.id,
        expiryTime: question.expiryTime,
        unit: 'seconds'
      });
    } else {
      console.log('[AddQuestion] No expiryTime provided. Schema default will be used.', {
        questionId: question?.id,
        schemaDefaultExpiryTime: 30,
        unit: 'seconds'
      });
    }
    if (resolvedAiAllowed && resolvedAiExpiryTime !== undefined && !isValidExpirySeconds(resolvedAiExpiryTime)) {
      console.warn('[AddQuestion] Invalid aiExpiryTime:', resolvedAiExpiryTime);
      return res.status(400).json({ message: 'Invalid aiExpiryTime. It must be a positive number of seconds.' });
    }

    if (resolvedAiAllowed && resolvedAiExpiryTime !== undefined) {
      console.log('[AddQuestion] AI expiry provided by client or inherited from question expiry.', {
        questionId: question?.id,
        aiExpiryTime: resolvedAiExpiryTime,
        unit: 'seconds'
      });
    } else if (!resolvedAiAllowed) {
      console.log('[AddQuestion] AI hints/check disabled for this question.', {
        questionId: question?.id,
      });
    } else {
      console.log('[AddQuestion] No aiExpiryTime provided. Schema default will be used.', {
        questionId: question?.id,
        schemaDefaultAiExpiryTime: 30,
        unit: 'seconds'
      });
    }

    // Staged questions are created with released:false and have no
    // releasedAt until the teacher hits the release endpoint. Live-created
    // questions (legacy flow) default to released:true and get a releasedAt
    // stamp now so the expiry timer matches the createdAt window.
    const stagedAsDraft = question?.released === false;

    // Authoritative lessonName resolution — the client used to stamp this
    // from stale UI state (e.g. a previously-typed name like "goldy"), which
    // drifted from the actual active Lesson.name and broke the report join.
    // For released questions the active lesson always wins; only staged
    // drafts (no active lesson yet, or explicitly deferred) may keep the
    // client-supplied value.
    //
    // PERMANENT ORPHAN FIX: if a released question comes in for a room with
    // no active Lesson, auto-create a Lesson doc up-front so the classwork
    // is never written with a lessonName that has no owning Lesson. This
    // eliminates the class-summary "no lesson found" bug at the source
    // instead of relying on post-hoc /sync-orphan-lessons cleanup.
    let resolvedLessonName = String(question?.lessonName || '').trim();
    if (!stagedAsDraft && roomId) {
      const activeLesson = await Lesson.findOne({ roomId, status: 'active' })
        .sort({ startedAt: -1 })
        .select('name');
      if (activeLesson?.name) {
        const authoritative = String(activeLesson.name).trim();
        if (authoritative && authoritative !== resolvedLessonName) {
          console.log(
            `[AddQuestion] Overriding client lessonName="${resolvedLessonName}" with active lesson name="${authoritative}" for roomId=${roomId}`,
          );
          resolvedLessonName = authoritative;
        }
      } else {
        // No active lesson AND released question → orphan-in-waiting. Prefer
        // the client-supplied name; fall back to a timestamp so the Lesson
        // always has a stable identifier.
        const fallbackName =
          resolvedLessonName ||
          new Date()
            .toISOString()
            .replace('T', ' ')
            .slice(0, 16);

        // Reuse an ended Lesson doc if one already carries this name in
        // this room — avoids creating a duplicate every time a teacher
        // adds a question after ending a lesson but before starting a new
        // one. The report path will happily re-run on the existing doc.
        let ownerLesson = await Lesson.findOne({
          roomId,
          name: fallbackName,
        })
          .sort({ startedAt: -1 })
          .select('_id name');

        if (!ownerLesson) {
          const ctx = await resolveSessionContext(roomId);
          const now = new Date();
          ownerLesson = await Lesson.create({
            name: fallbackName,
            roomId,
            sessionId: ctx?.sessionId || null,
            classroomId: ctx?.classroomId || null,
            startedAt: now,
            endedAt: now,
            status: 'ended',
          });
          console.log(
            `[AddQuestion] Auto-created Lesson doc "${fallbackName}" (id=${ownerLesson._id}) for roomId=${roomId} — no active lesson existed.`,
          );
        }
        resolvedLessonName = String(ownerLesson.name).trim();
      }
    }

    const newQuestion = await ClassworkModel.create({
      ...question,
      roomId,
      lessonName: resolvedLessonName,
      aiAllowed: resolvedAiAllowed,
      aiExpiryTime: resolvedAiAllowed ? resolvedAiExpiryTime : question?.expiryTime,
      released: !stagedAsDraft,
      releasedAt: stagedAsDraft ? null : new Date(),
    });
    if (req.file){
      newQuestion.image = req.file.location;
    }
    await newQuestion.save();

    // Fire the standard-solution precompute off the response path. Writes back
    // to this doc when it succeeds; per-submission feedback reads it via
    // buildCachedContext() and folds it into the systemInstruction prefix.
    schedulePrecomputes(newQuestion, { correctAnswer: question?.correctAnswer });

    const createdAtTime = new Date(newQuestion.createdAt).getTime();
    const expiresAt = Number.isFinite(createdAtTime)
      ? new Date(createdAtTime + (newQuestion.expiryTime * 1000)).toISOString()
      : null;
    const aiExpiresAt = Number.isFinite(createdAtTime)
      ? new Date(createdAtTime + (newQuestion.aiExpiryTime * 1000)).toISOString()
      : null;
    console.log('[AddQuestion] Question created:', {
      id: newQuestion.id,
      createdAt: newQuestion.createdAt,
      expiryTime: newQuestion.expiryTime,
      aiAllowed: newQuestion.aiAllowed,
      aiExpiryTime: newQuestion.aiExpiryTime,
      expiresAt,
      aiExpiresAt,
      roomId: newQuestion.roomId,
      image: newQuestion.image,
      now: new Date().toISOString()
    });
    res.status(201).json({
      ...newQuestion.toObject(),
      image: newQuestion.image // This will be the S3/Spaces URL if uploaded
    });
  } catch (err) {
    console.error('Error in addQuestion:', err);
    res.status(500).json({ message: 'Error adding question', error: err.message });
  }
};

// Release a staged question. Flips released=true and stamps releasedAt so
// the expiry timer starts from now, while createdAt stays as the original
// staging time (preserves audit trail). Also snaps the classwork's
// lessonName onto whatever lesson is active right now, so a draft that was
// staged before the lesson started (or during a different lesson) still
// reports under the correct Lesson doc.
export const releaseQuestion = async (req, res) => {
  try {
    const { questionId } = req.params;
    const { roomId } = req.body || {};
    const filter = roomId ? { id: questionId, roomId } : { id: questionId };
    const patch = { released: true, releasedAt: new Date() };
    if (roomId) {
      const activeLesson = await Lesson.findOne({ roomId, status: 'active' })
        .sort({ startedAt: -1 })
        .select('name');
      if (activeLesson?.name) {
        patch.lessonName = String(activeLesson.name).trim();
      } else {
        // No active lesson but this question is going live to students —
        // same orphan-prevention as addQuestion. Prefer the classwork's
        // current lessonName (whatever the client stamped at stage time),
        // else the client-supplied one from the release body, else a UTC
        // timestamp. Reuse an existing Lesson with that name if one exists.
        const existing = await ClassworkModel.findOne(filter)
          .select('lessonName')
          .lean();
        const fallbackName =
          String(existing?.lessonName || req.body?.lessonName || '').trim() ||
          new Date().toISOString().replace('T', ' ').slice(0, 16);
        let ownerLesson = await Lesson.findOne({
          roomId,
          name: fallbackName,
        })
          .sort({ startedAt: -1 })
          .select('_id name');
        if (!ownerLesson) {
          const ctx = await resolveSessionContext(roomId);
          const now = new Date();
          ownerLesson = await Lesson.create({
            name: fallbackName,
            roomId,
            sessionId: ctx?.sessionId || null,
            classroomId: ctx?.classroomId || null,
            startedAt: now,
            endedAt: now,
            status: 'ended',
          });
          console.log(
            `[ReleaseQuestion] Auto-created Lesson doc "${fallbackName}" (id=${ownerLesson._id}) for roomId=${roomId} — no active lesson existed.`,
          );
        }
        patch.lessonName = String(ownerLesson.name).trim();
      }
    }
    const question = await ClassworkModel.findOneAndUpdate(
      filter,
      { $set: patch },
      { new: true }
    );
    if (!question) {
      return res.status(404).json({ message: 'Question not found' });
    }
    // Warm Gemini's implicit prefix cache with a synthetic submission so
    // the first real student pays a warm-cache latency instead of a cold
    // one. Fire-and-forget — never blocks the release response.
    scheduleFeedbackWarmup(question);
    res.status(200).json({
      message: 'Question released',
      question: {
        ...question.toObject(),
        // Mirror addQuestion's response shape so the teacher UI can reuse
        // the same client-side render path.
        image: question.image,
      },
    });
  } catch (err) {
    console.error('Error in releaseQuestion:', err);
    res.status(500).json({ message: 'Error releasing question', error: err.message });
  }
};

// Resolve teacherId + class size from a roomId by walking Session → Classroom.
// Both callers below (submitAnswer, submitAnswerStream) need the same lookup.
async function resolveTeacherAndClassSize({ roomId, teacherId }) {
  let resolvedTeacherId = teacherId || null;
  let resolvedClassSize = null;
  if (!roomId) return { resolvedTeacherId, resolvedClassSize };

  const escapedRoomId = roomId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

  if (!resolvedTeacherId) {
    try {
      const session = await Session.findOne({
        sessionUrl: { $regex: escapedRoomId, $options: 'i' },
      });
      if (session?.classroomId) {
        const classroom = await Classroom.findById(session.classroomId)
          .select('teacherId studentIds')
          .lean();
        resolvedTeacherId = classroom?.teacherId || null;
        resolvedClassSize = Array.isArray(classroom?.studentIds)
          ? classroom.studentIds.length
          : null;
      }
    } catch (err) {
      console.error('[Classwork] Failed to resolve teacherId from roomId:', err);
    }
  }

  if (resolvedClassSize == null) {
    try {
      const session = await Session.findOne({
        sessionUrl: { $regex: escapedRoomId, $options: 'i' },
      }).select('classroomId');
      if (session?.classroomId) {
        const classroom = await Classroom.findById(session.classroomId)
          .select('studentIds')
          .lean();
        resolvedClassSize = Array.isArray(classroom?.studentIds)
          ? classroom.studentIds.length
          : null;
      }
    } catch (err) {
      console.error('[Classwork] Failed to resolve class size from roomId:', err);
    }
  }

  return { resolvedTeacherId, resolvedClassSize };
}

// Everything both submit paths need before touching the AI, packaged up.
// Returns either { error: { status, body } } (bail out and respond) or the
// prepared context that both paths feed into the AI call.
async function prepareClassworkSubmission(req) {
  const {
    id,
    questionId,
    studentId,
    studentName,
    answer,
    roomId,
    aiUsed,
    teacherId,
    overrideQuestionText,
    gradeLevel,
  } = req.body;

  const requestedGradeLevel = normalizeGradeLevel(gradeLevel);

  // Wave 1: fire the two independent lookups at the same time. The
  // teacher/class-size lookup is on the AI critical path (teacherId feeds
  // getTeacherPromptCached at the very start of the Gemini call) but only
  // depends on req.body, so we start it in parallel with the question fetch
  // instead of blocking on it first as before.
  const lookup = roomId ? { _id: id, id: questionId, roomId } : { id: questionId };
  const teacherClassSizePromise = resolveTeacherAndClassSize({ roomId, teacherId });
  const question = await ClassworkModel.findOne(lookup).sort({ createdAt: -1 });

  if (!question) {
    // Drain the in-flight teacher/class lookup so it doesn't become an
    // unhandled rejection on the error path.
    teacherClassSizePromise.catch(() => {});
    return {
      error: {
        status: 404,
        body: { message: roomId ? 'Question not found for this room' : 'Question not found' },
      },
    };
  }
  if (!question.roomId && roomId) question.roomId = roomId;

  if (!question.released) {
    teacherClassSizePromise.catch(() => {});
    return {
      error: {
        status: 403,
        body: { message: 'This question has not been released yet.' },
      },
    };
  }

  if (question.format === 'textbox') {
    const textboxLimit = Number(question.maxLength) > 0 ? Number(question.maxLength) : 2000;
    const answerText = typeof answer === 'string' ? answer : '';
    if (answerText.length > textboxLimit) {
      teacherClassSizePromise.catch(() => {});
      return {
        error: {
          status: 400,
          body: { message: `Answer exceeds ${textboxLimit} character limit.` },
        },
      };
    }
  }

  // aiExpiryTime on the question is the per-click AI cooldown enforced by
  // the FE, not a total window since createdAt. The answer-window check
  // above already gates whether the student can submit at all. So AI runs
  // whenever aiAllowed is true.
  const aiAllowed = question.aiAllowed !== false;
  const aiExpired = !aiAllowed;

  const { answer: normalizedAnswer, uploadPromise: answerImageUploadPromise } =
    normalizeSubmittedAnswer(answer, question.format, {
      roomId: question.roomId || roomId,
      questionId: question.id || questionId,
      studentId,
    });

  // When the student is iterating on an AI-generated follow-up question,
  // the frontend sends `overrideQuestionText` so AI sees the new question.
  const questionTextForAi = (typeof overrideQuestionText === 'string' && overrideQuestionText.trim())
    ? overrideQuestionText.trim()
    : question.question;
  const isFollowUp = questionTextForAi !== question.question;

  // Wave 2: everything that depends on the question doc runs concurrently
  // (aiReport for Ask/Tell submissionNumber, session-id for the usage
  // bucket) alongside the wave-1 teacher/class-size promise. Total prep
  // latency becomes ~ max(question, max(aiReport, sessionId, teacherClass))
  // instead of the previous sum of all four sequential awaits.
  const existingReportPromise = ClassworkAiReport.findOne({
    roomId: question.roomId,
    questionId: question.id,
    studentId,
  })
    .select('interactions._id')
    .lean();
  const sessionIdPromise = resolveSessionIdForRoom(
    question.roomId || roomId,
    question.lessonName,
  );

  const interactionId = new mongoose.Types.ObjectId();
  const cachedContext = buildCachedContext(question);

  const [{ resolvedTeacherId, resolvedClassSize }, existingReport, sessionIdForUsage] =
    await Promise.all([
      teacherClassSizePromise,
      existingReportPromise,
      sessionIdPromise,
    ]);
  const instructionLanguage = await resolveInstructionLanguage(sessionIdForUsage);
  const priorInteractionCount = Array.isArray(existingReport?.interactions)
    ? existingReport.interactions.length
    : 0;
  const previousInteractionId = priorInteractionCount > 0
    ? existingReport.interactions[priorInteractionCount - 1]._id
    : null;
  // 1-based attempt number for THIS submission on this (student, question).
  // Drives the Ask/Tell pedagogy: odd attempts (1,3,5…) ask the student to
  // recall the method themselves; even attempts (2,4,6…) explain it. Resets
  // naturally per question because the report is keyed per (room,question,student).
  const submissionNumber = priorInteractionCount + 1;

  return {
    question,
    studentId,
    studentName,
    aiUsed,
    aiAllowed,
    aiExpired,
    resolvedTeacherId,
    resolvedClassSize,
    requestedGradeLevel,
    normalizedAnswer,
    answerImageUploadPromise,
    questionTextForAi,
    isFollowUp,
    previousInteractionId,
    interactionId,
    submissionNumber,
    cachedContext,
    sessionIdForUsage,
    instructionLanguage,
    roomId,
    questionId,
  };
}

// Everything both submit paths do AFTER the AI has returned: fold the
// canonical solution back, update the common-mistake bank + threshold
// state, mutate the submission row, save the question, and upsert the
// per-student AI report. Kept in one place so the non-stream and stream
// controllers can't drift apart.
async function persistClassworkFeedback({ ctx, aiResult }) {
  const {
    question,
    studentId,
    studentName,
    aiUsed,
    aiExpired,
    resolvedClassSize,
    requestedGradeLevel,
    normalizedAnswer,
    answerImageUploadPromise,
    questionTextForAi,
    previousInteractionId,
    interactionId,
  } = ctx;

  // Strip the fat base64 the AI path used inline. Mongo only stores the CDN
  // URL, which the background upload patches in later (see below). Never
  // await the upload here — Gemini is on the critical path, S3 is not.
  if (
    normalizedAnswer &&
    typeof normalizedAnswer === 'object' &&
    !Array.isArray(normalizedAnswer)
  ) {
    if (normalizedAnswer.imageData) {
      delete normalizedAnswer.imageData;
    }
  }

  if (!question.standardSolution && aiResult.standardSolution) {
    question.standardSolution = String(aiResult.standardSolution).trim();
    question.solutionCapturedAt = new Date();
  }

  const isCorrect = Boolean(aiResult.correct);
  const feedback = aiResult.hintStream || '';

  const effectiveClassSize = Number(resolvedClassSize) > 0
    ? Number(resolvedClassSize)
    : 0;
  const commonMistakeThreshold = resolveCommonMistakeThreshold({
    classSize: effectiveClassSize,
    gradeLevel: requestedGradeLevel,
  });

  const aiCache = question.aiFeedbackCache || {};
  aiCache.threshold = commonMistakeThreshold;
  if (commonMistakeThreshold <= 0) {
    aiCache.enabled = false;
  }

  const currentMistakeBank = Array.isArray(question.commonMistakeBank)
    ? [...question.commonMistakeBank]
    : [];
  const rawMistakeTitle = aiResult?.commonMistake?.title || '';
  const normalizedTitle = normalizeMistakeTitle(rawMistakeTitle);
  const isCommonMistake = Boolean(aiResult?.commonMistake?.isCommon);
  if (
    commonMistakeThreshold > 0 &&
    !isCorrect &&
    isCommonMistake &&
    normalizedTitle
  ) {
    const hasTitleAlready = currentMistakeBank.some(
      (m) => normalizeMistakeTitle(m?.title) === normalizedTitle,
    );
    if (!hasTitleAlready) {
      const answerLatex = String(aiResult?.commonMistake?.answerLatex || '').trim();
      currentMistakeBank.push({
        title: String(rawMistakeTitle).trim(),
        studentId,
        studentName,
        studentAnswer: answerLatex || formatSubmittedAnswerText(normalizedAnswer),
        feedback,
        answerLatex,
        interactionId,
        createdAt: new Date(),
      });
    }
  }
  question.commonMistakeBank = currentMistakeBank;

  const distinctTitles = new Set(
    currentMistakeBank
      .map((m) => normalizeMistakeTitle(m?.title))
      .filter(Boolean),
  ).size;

  if (
    commonMistakeThreshold > 0 &&
    !aiCache.enabled &&
    distinctTitles >= commonMistakeThreshold
  ) {
    aiCache.enabled = true;
    aiCache.cachedAt = new Date();
    aiCache.promptSnapshot = String(aiResult?.standardPromptText || '').trim();
    aiCache.teacherPromptSnapshot = String(aiResult?.teacherPromptText || '').trim();
    aiCache.questionSnapshot = question.question || '';
    aiCache.standardSolution = String(
      question.standardSolution || aiResult.standardSolution || ''
    ).trim();
    aiCache.commonMistakes = currentMistakeBank;
  }
  question.aiFeedbackCache = aiCache;

  const existingSubmissionIndex = question.submitted.findIndex((s) => s.studentId === studentId);
  if (existingSubmissionIndex !== -1) {
    const submission = question.submitted[existingSubmissionIndex];
    submission.answer = normalizedAnswer;
    submission.isCorrect = isCorrect;
    submission.aiUsed = aiUsed;
    submission.studentName = studentName;
    submission.feedback = feedback;
    submission.submittedAt = new Date();
  } else {
    question.submitted.push({
      studentId,
      studentName,
      answer: normalizedAnswer,
      isCorrect,
      aiUsed,
      feedback,
      submittedAt: new Date(),
    });
  }
  await question.save();

  // Persist per-interaction AI report data (questions, answer, hint,
  // diagnostic training). Each interaction gets its own ObjectId so the
  // matching `trainingHistory` entry can reference it via `interactionId`.
  try {
    const interactionAt = new Date();
    const part1 = toStringArray(aiResult.part1);
    const part2 = toStringArray(aiResult.part2);
    const part3 = toStringArray(aiResult.part3);
    const interaction = {
      _id: interactionId,
      previousInteractionId,
      questionText: questionTextForAi,
      studentAnswer: normalizedAnswer,
      hintStream: aiResult.hintStream || '',
      part1,
      part2,
      part3,
      standardSolution: aiResult.standardSolution || '',
      commonMistake: {
        title: aiResult?.commonMistake?.title || '',
        isCommon: Boolean(aiResult?.commonMistake?.isCommon),
        answerLatex: aiResult?.commonMistake?.answerLatex || '',
      },
      advancedChallenge: {
        congratulations: aiResult.advancedChallenge?.congratulations || '',
        question: aiResult.advancedChallenge?.question || '',
      },
      correct: isCorrect,
      timestamp: interactionAt,
    };

    const pushOps = { interactions: interaction };
    if (part3.length > 0) {
      pushOps.trainingHistory = {
        interactionId,
        part3,
        timestamp: interactionAt,
      };
    }

    const reportSet = {
      studentName: studentName || 'Unknown',
      lastAnswer: normalizedAnswer,
      lastHintStream: aiResult.hintStream || '',
    };
    if (!aiExpired && typeof aiResult.standardPromptHash === 'string') {
      reportSet.standardPromptHash = aiResult.standardPromptHash;
    }

    await ClassworkAiReport.findOneAndUpdate(
      { roomId: question.roomId, questionId: question.id, studentId },
      {
        $setOnInsert: {
          roomId: question.roomId,
          questionId: question.id,
          studentId,
          originalQuestion: question.question,
        },
        $set: reportSet,
        $push: pushOps,
      },
      { upsert: true, new: true }
    );
  } catch (reportErr) {
    console.error('[Classwork] Failed to upsert AI report:', reportErr);
  }

  // Fire-and-forget: when the handwriting upload eventually resolves, patch
  // both docs' answer.imageUrl in place. This runs completely off the request
  // path — the SSE `done` event has already fired by the time this executes,
  // and the doc initially has imageUrl='' until this catches up. Teacher-side
  // views may briefly see no image; typically only a few seconds.
  if (answerImageUploadPromise && typeof answerImageUploadPromise.then === 'function') {
    const questionMongoId = question._id;
    const questionRoomId = question.roomId;
    const questionPublicId = question.id;
    answerImageUploadPromise
      .then((uploadedUrl) => {
        if (!uploadedUrl) return;
        return Promise.all([
          ClassworkModel.updateOne(
            { _id: questionMongoId, 'submitted.studentId': studentId },
            { $set: { 'submitted.$.answer.imageUrl': uploadedUrl } },
          ).catch((err) =>
            console.error('[Classwork] deferred imageUrl patch on ClassworkModel failed:', err),
          ),
          ClassworkAiReport.updateOne(
            {
              roomId: questionRoomId,
              questionId: questionPublicId,
              studentId,
              'interactions._id': interactionId,
            },
            {
              $set: {
                'interactions.$.studentAnswer.imageUrl': uploadedUrl,
                'lastAnswer.imageUrl': uploadedUrl,
              },
            },
          ).catch((err) =>
            console.error('[Classwork] deferred imageUrl patch on ClassworkAiReport failed:', err),
          ),
        ]);
      })
      .catch((err) => {
        console.error('[Classwork] deferred handwriting upload rejected:', err);
      });
  }

  return {
    isCorrect,
    feedback,
    commonMistakeThreshold,
    distinctTitles,
  };
}

function buildSubmissionResponseBody({ ctx, aiResult, isCorrect, feedback, commonMistakeThreshold, distinctTitles }) {
  const {
    question,
    normalizedAnswer,
    questionTextForAi,
    isFollowUp,
    interactionId,
    previousInteractionId,
    aiAllowed,
    aiExpired,
  } = ctx;
  return {
    message: 'Answer submitted',
    isCorrect,
    aiAllowed,
    aiExpired,
    debug: {
      originalQuestion: question.question,
      questionTextForAi,
      isFollowUp,
      studentAnswer: normalizedAnswer,
      format: question.format,
      expectedAnswer: isFollowUp ? null : (question.correctAnswer ?? null),
      interactionId: String(interactionId),
      previousInteractionId: previousInteractionId ? String(previousInteractionId) : null,
      commonMistakeThreshold,
      cachedCommonMistakeCount: distinctTitles,
      hasCachedSolution: Boolean(question.standardSolution),
    },
    // DIAGNOSTIC: student sees hintStream + part1 + part2. Teacher's
    //             report shows the full part1/part2/part3 per attempt.
    // MASTERY: student sees advancedChallenge (congratulations + question);
    //          teacher sees the final answer marked correct.
    // part3 is intentionally NOT returned to the student — it belongs only
    // in the teacher report.
    ai: projectAiForStudent(aiResult),
    feedback,
    correctAnswer: question.correctAnswer,
    data: question.submitted,
  };
}

// Submit answer + get AI feedback (single merged endpoint replacing /submit + /ai-hint)
export const submitAnswer = async (req, res) => {
  try {
    const prepared = await prepareClassworkSubmission(req);
    if (prepared.error) {
      return res.status(prepared.error.status).json(prepared.error.body);
    }
    const ctx = prepared;

    let aiResult = emptyAiFeedback();
    let aiFailed = false;

    if (!ctx.aiExpired) {
      // Exact-match fast path — see the streaming path for the rationale.
      // Applies here too so the non-stream fallback stays symmetrical.
      const fastPathResult = tryFastPathAiResult({
        answer: ctx.normalizedAnswer,
        correctAnswer: ctx.question.correctAnswer,
        // Task 8: pass the precompute-derived answer so fill-blanks
        // without an explicit teacher-set correctAnswer can still
        // short-circuit the obvious-correct case.
        derivedCorrectAnswer: ctx.question.derivedCorrectAnswer,
        format: ctx.question.format,
        studentName: ctx.studentName,
        isFollowUp: ctx.isFollowUp,
      });

      // Answer-hash dedup: if another student already got Gemini feedback
      // for this same (question, normalized answer, ASK/TELL parity) within
      // the cache TTL, reuse it instead of paying for a fresh call.
      const answerHash = fingerprintAnswer({
        answer: ctx.normalizedAnswer,
        format: ctx.question.format,
        normalizedAnswerText: typeof ctx.normalizedAnswer === 'string'
          ? ctx.normalizedAnswer
          : '',
        isFollowUp: ctx.isFollowUp,
      });
      const cacheKey = buildFeedbackCacheKey({
        questionId: ctx.question.id,
        answerHash,
        submissionNumber: ctx.submissionNumber,
      });
      const cachedAiResult = !fastPathResult && cacheKey ? getCachedFeedback(cacheKey) : null;

      if (fastPathResult) {
        console.log('[Classwork] Fast-path exact-match HIT — skipping Gemini call', {
          questionId: ctx.question.id,
          format: ctx.question.format,
        });
        aiResult = fastPathResult;
      } else if (cachedAiResult) {
        console.log('[Classwork] Answer-hash cache HIT — skipping Gemini call', {
          questionId: ctx.question.id,
          cacheKey,
        });
        aiResult = cachedAiResult;
      } else {
        try {
          // Skip the per-call solution compute when we've already precomputed
          // one at question-create time — buildCachedContext folds it into
          // the stable systemInstruction prefix.
          const hasPrecomputedSolution = Boolean(ctx.question.standardSolution);
          aiResult = await getClassworkAiFeedback({
            questionText: ctx.questionTextForAi,
            answer: ctx.normalizedAnswer,
            correctAnswer: ctx.isFollowUp ? '' : ctx.question.correctAnswer,
            derivedCorrectAnswer: ctx.isFollowUp ? '' : (ctx.question.derivedCorrectAnswer || ''),
            questionImage: ctx.isFollowUp ? null : (ctx.question.image || null),
            format: ctx.question.format,
            studentName: ctx.studentName,
            studentId: ctx.studentId,
            classroomId: ctx.question.classroomId || null,
            teacherId: ctx.resolvedTeacherId,
            questionId: ctx.question.id,
            maxOutputTokens: ctx.question.maxOutputTokens,
            sessionId: ctx.sessionIdForUsage,
            interactionId: String(ctx.interactionId),
            previousInteractionId: ctx.previousInteractionId ? String(ctx.previousInteractionId) : '',
            submissionNumber: ctx.submissionNumber,
            cachedContext: ctx.cachedContext,
            computeStandardSolution: !hasPrecomputedSolution,
            instructionLanguage: ctx.instructionLanguage,
          });
          if (cacheKey) setCachedFeedback(cacheKey, aiResult);
        } catch (aiErr) {
          console.error('[Classwork] AI feedback failed:', aiErr);
          aiFailed = true;
        }
      }
    }

    if (aiFailed) {
      return res.status(503).json({
        message: 'AI feedback is temporarily unavailable. Please try again shortly.',
        aiFailed: true,
        aiAllowed: ctx.aiAllowed,
        aiExpired: ctx.aiExpired,
      });
    }

    const { isCorrect, feedback, commonMistakeThreshold, distinctTitles } =
      await persistClassworkFeedback({ ctx, aiResult });

    // Opportunistically pre-generate the class report in the background so
    // end-lesson can reuse a fresh copy instead of paying a cold Gemini call.
    maybeScheduleReportCheckpoint({
      roomId: ctx.question.roomId,
      lessonName: ctx.question.lessonName,
    });

    res.status(200).json(
      buildSubmissionResponseBody({
        ctx,
        aiResult,
        isCorrect,
        feedback,
        commonMistakeThreshold,
        distinctTitles,
      }),
    );
  } catch (err) {
    console.error('[Classwork] submitAnswer error:', err);
    res.status(500).json({ message: 'Error submitting answer', error: err.message });
  }
};

// Emit synthetic body/body_close events for a shaped AI result on the
// non-Gemini branches (fast-path, answer-hash cache). Keeps the SSE
// wire contract uniform so the client's per-line accumulator doesn't
// need to branch on cache-hit vs live stream.
function replayBodyEvents(res, aiResult) {
  if (!aiResult) return;
  const replay = (field) => {
    const items = Array.isArray(aiResult[field]) ? aiResult[field] : [];
    items.forEach((rawText, index) => {
      const text = String(rawText ?? '');
      if (text) writeSseEvent(res, 'body', { field, index, chunk: text });
      writeSseEvent(res, 'body_close', { field, index, text });
    });
  };
  replay('part1');
  replay('part2');
}

// Small SSE writer. Each event is a single `event:` + `data:` pair
// terminated by a blank line, per the spec. Keeps the payload one JSON
// object per event so the client can `JSON.parse(evt.data)` uniformly.
function writeSseEvent(res, event, data) {
  if (res.writableEnded) return;
  try {
    res.write(`event: ${event}\n`);
    res.write(`data: ${JSON.stringify(data)}\n\n`);
    if (typeof res.flush === 'function') res.flush();
  } catch (err) {
    console.error('[Classwork][stream] Failed to write SSE event:', err);
  }
}

// Streaming variant of submitAnswer. Emits `hint` events with decoded
// `hintStream` deltas as Gemini produces them, then a single `done`
// event whose payload matches the non-stream /submit response body
// exactly — client renderers stay identical after the stream ends.
export const submitAnswerStream = async (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  // Nginx-style buffers can starve short SSE messages; the header is a
  // no-op elsewhere and safe to always set.
  res.setHeader('X-Accel-Buffering', 'no');
  if (typeof res.flushHeaders === 'function') res.flushHeaders();

  let clientGone = false;
  req.on('close', () => {
    clientGone = true;
  });

  try {
    const prepared = await prepareClassworkSubmission(req);
    if (prepared.error) {
      writeSseEvent(res, 'error', {
        status: prepared.error.status,
        ...prepared.error.body,
      });
      return res.end();
    }
    const ctx = prepared;

    let aiResult = emptyAiFeedback();
    let aiFailed = false;
    // Verdict is captured out-of-band by the verdict scanner (fires as soon
    // as `"correct":…` shows up in the Gemini stream). We stash it here so
    // the follow-on hint_complete event can include it in the same payload
    // without asking the client to correlate two events.
    let lastVerdict = null;

    if (!ctx.aiExpired) {
      // Exact-match fast path: for mcq / fill-blanks / textbox, when the
      // student's answer deterministically matches the teacher's reference,
      // skip Gemini entirely and reply with a canned "correct" message.
      // Handwriting and follow-ups always fall through. See lever C in
      // waiting_time_plans.txt — this is what makes right-first-try
      // submissions land in <500ms.
      const fastPathResult = tryFastPathAiResult({
        answer: ctx.normalizedAnswer,
        correctAnswer: ctx.question.correctAnswer,
        // Task 8: pass the precompute-derived answer so fill-blanks
        // without an explicit teacher-set correctAnswer can still
        // short-circuit the obvious-correct case.
        derivedCorrectAnswer: ctx.question.derivedCorrectAnswer,
        format: ctx.question.format,
        studentName: ctx.studentName,
        isFollowUp: ctx.isFollowUp,
      });
      if (fastPathResult) {
        console.log('[Classwork][stream] Fast-path exact-match HIT — skipping Gemini call', {
          questionId: ctx.question.id,
          format: ctx.question.format,
        });
        aiResult = fastPathResult;
        if (!clientGone) {
          writeSseEvent(res, 'verdict', { correct: true });
          if (aiResult.hintStream) {
            writeSseEvent(res, 'hint', { chunk: aiResult.hintStream });
          }
          writeSseEvent(res, 'hint_complete', {
            hintStream: aiResult.hintStream || '',
            correct: true,
          });
          replayBodyEvents(res, aiResult);
        }
      }

      // Answer-hash dedup: if another student already got Gemini feedback
      // for this same (question, normalized answer, ASK/TELL parity) within
      // the cache TTL, replay the cached hintStream as a single SSE 'hint'
      // event and skip the Gemini call entirely. The client's `done` event
      // still carries the full projected AI shape.
      const answerHash = fingerprintAnswer({
        answer: ctx.normalizedAnswer,
        format: ctx.question.format,
        normalizedAnswerText: typeof ctx.normalizedAnswer === 'string'
          ? ctx.normalizedAnswer
          : '',
        isFollowUp: ctx.isFollowUp,
      });
      const cacheKey = buildFeedbackCacheKey({
        questionId: ctx.question.id,
        answerHash,
        submissionNumber: ctx.submissionNumber,
      });
      const cachedAiResult = !fastPathResult && cacheKey ? getCachedFeedback(cacheKey) : null;

      if (fastPathResult) {
        // Already handled above — nothing more to do on the AI path.
      } else if (cachedAiResult) {
        console.log('[Classwork][stream] Answer-hash cache HIT — skipping Gemini call', {
          questionId: ctx.question.id,
          cacheKey,
        });
        aiResult = cachedAiResult;
        if (!clientGone) {
          // Same verdict + hint contract as the live Gemini branch, just
          // replayed instantly from the answer-hash cache so the client
          // doesn't need to branch on cache-hit vs miss.
          writeSseEvent(res, 'verdict', { correct: Boolean(aiResult.correct) });
          if (aiResult.hintStream) {
            writeSseEvent(res, 'hint', { chunk: aiResult.hintStream });
          }
          writeSseEvent(res, 'hint_complete', {
            hintStream: aiResult.hintStream || '',
            correct: Boolean(aiResult.correct),
          });
          replayBodyEvents(res, aiResult);
        }
      } else {
        try {
          const hasPrecomputedSolution = Boolean(ctx.question.standardSolution);

          aiResult = await getClassworkAiFeedbackStream({
            questionText: ctx.questionTextForAi,
            answer: ctx.normalizedAnswer,
            correctAnswer: ctx.isFollowUp ? '' : ctx.question.correctAnswer,
            derivedCorrectAnswer: ctx.isFollowUp ? '' : (ctx.question.derivedCorrectAnswer || ''),
            questionImage: ctx.isFollowUp ? null : (ctx.question.image || null),
            format: ctx.question.format,
            studentName: ctx.studentName,
            studentId: ctx.studentId,
            classroomId: ctx.question.classroomId || null,
            teacherId: ctx.resolvedTeacherId,
            questionId: ctx.question.id,
            maxOutputTokens: ctx.question.maxOutputTokens,
            sessionId: ctx.sessionIdForUsage,
            interactionId: String(ctx.interactionId),
            previousInteractionId: ctx.previousInteractionId ? String(ctx.previousInteractionId) : '',
            submissionNumber: ctx.submissionNumber,
            cachedContext: ctx.cachedContext,
            computeStandardSolution: !hasPrecomputedSolution,
            instructionLanguage: ctx.instructionLanguage,
            onHintDelta: (chunk) => {
              if (clientGone) return;
              writeSseEvent(res, 'hint', { chunk });
            },
            // Verdict lands within a token or two of the first Gemini chunk
            // (schema puts `correct` first). Capture it so hint_complete
            // can ship both the verdict and the assembled hint in a single
            // event without racing.
            onVerdict: (isCorrect) => {
              if (clientGone) return;
              lastVerdict = Boolean(isCorrect);
              writeSseEvent(res, 'verdict', { correct: lastVerdict });
            },
            // Fires when the hintStream JSON string terminates — the trailing
            // pedagogy fields (part1/2/3/advancedChallenge) are still
            // streaming after this. Ships the assembled hint so the client
            // can transition the modal to "feedback ready" ~3-5s before the
            // full response completes.
            onHintClose: (fullHint) => {
              if (clientGone) return;
              writeSseEvent(res, 'hint_complete', {
                hintStream: fullHint,
                correct: lastVerdict,
              });
            },
            // Per-chunk body deltas for part1[] / part2[] — the client
            // types each item into its own line under the hintStream so
            // the whole feedback body streams as one continuous popup
            // instead of jumping in at `done`.
            onBodyDelta: ({ field, index, chunk }) => {
              if (clientGone) return;
              writeSseEvent(res, 'body', { field, index, chunk });
            },
            // Marks a body line as fully decoded. Client swaps the plain
            // text for math-typeset markup once caught up.
            onBodyClose: ({ field, index, text }) => {
              if (clientGone) return;
              writeSseEvent(res, 'body_close', { field, index, text });
            },
          });

          if (cacheKey) setCachedFeedback(cacheKey, aiResult);
        } catch (aiErr) {
          console.error('[Classwork][stream] AI feedback failed:', aiErr);
          aiFailed = true;
        }
      }
    }

    if (aiFailed) {
      writeSseEvent(res, 'error', {
        status: 503,
        message: 'AI feedback is temporarily unavailable. Please try again shortly.',
        aiFailed: true,
        aiAllowed: ctx.aiAllowed,
        aiExpired: ctx.aiExpired,
      });
      return res.end();
    }

    const { isCorrect, feedback, commonMistakeThreshold, distinctTitles } =
      await persistClassworkFeedback({ ctx, aiResult });

    // Opportunistically pre-generate the class report in the background so
    // end-lesson can reuse a fresh copy instead of paying a cold Gemini call.
    maybeScheduleReportCheckpoint({
      roomId: ctx.question.roomId,
      lessonName: ctx.question.lessonName,
    });

    writeSseEvent(
      res,
      'done',
      buildSubmissionResponseBody({
        ctx,
        aiResult,
        isCorrect,
        feedback,
        commonMistakeThreshold,
        distinctTitles,
      }),
    );
    res.end();
  } catch (err) {
    console.error('[Classwork][stream] error:', err);
    writeSseEvent(res, 'error', {
      status: 500,
      message: 'Error submitting answer',
      error: err.message,
    });
    if (!res.writableEnded) res.end();
  }
};

// View answers for a single question (teacher side)
export const viewAnswers = async (req, res) => {
  try {
    const { questionId } = req.params;
    const question = await ClassworkModel.findOne({ id: questionId });
    if (!question) return res.status(404).json({ message: 'Question not found' });
    res.status(200).json({ submitted: question.submitted });
  } catch (err) {
    res.status(500).json({ message: 'Error fetching answers', error: err.message });
  }
};

// View all answers overview for a room (teacher side).
// Merges ClassworkModel.submitted (the live answer slice) with the
// ClassworkAiReport persisted history so the report modal can show the
// question image, AI Part 3 history, per-interaction trail, and any bonus
// question generated when the student answered correctly.
export const viewAllAnswers = async (req, res) => {
  try {
    const { roomId } = req.params;
    const { lessonName } = req.query;
    const filter = { roomId };
    if (lessonName !== undefined) filter.lessonName = lessonName;
    const questions = await ClassworkModel.find(filter);

    // Batch-load all AI reports for this room so we don't hit the DB once per
    // (question, student) pair. Index by `${questionId}::${studentId}`.
    const aiReports = await ClassworkAiReport.find({ roomId }).lean();
    const reportIndex = new Map();
    aiReports.forEach((r) => {
      reportIndex.set(`${r.questionId}::${r.studentId}`, r);
    });

    const data = questions.map((q) => {
      const submitted = q.submitted.map((s) => {
        const name = s.studentName || s.studentId || 'Unknown';
        const initials = name
          .split(' ')
          .map((p) => p[0])
          .join('')
          .slice(0, 2)
          .toUpperCase();

        const report = reportIndex.get(`${q.id}::${s.studentId}`) || null;

        return {
          // Existing shape — kept verbatim for backwards compatibility.
          name,
          initials,
          studentId: s.studentId,
          answer: formatSubmittedAnswerText(s.answer),
          answerImage: getSubmittedAnswerImage(s.answer),
          isCorrect: s.isCorrect || false,
          aiScore: s.aiScore || 0,
          aiUsed: s.aiUsed || '0x',
          feedback: s.feedback || '',
          preSubmitAnswers: s.preSubmitAnswers || [],
          submittedAt: s.submittedAt || null,

          // AI report fields (case-c storage). Empty defaults when no AI
          // history exists for this student/question.
          aiReport: report
            ? projectAiReport(report, { includeStudentAnswer: true })
            : {
                lastHintStream: '',
                trainingHistory: [],
                interactions: [],
                latestAdvancedQuestion: '',
                lastWrongInteraction: null,
                originalQuestion: '',
              },
        };
      });

      return {
        id: q.id,
        _id: q._id,
        label: q.label,
        title: q.title,
        question: q.question,
        // The question image is stored once on the Classwork document and
        // referenced by `q.id`. The frontend can use `questionImageId` as a
        // stable handle (per spec #9: avoid duplicating images).
        image: q.image || '',
        questionImageId: q.image ? q.id : '',
        lessonName: q.lessonName || '',
        format: q.format || q.formatLabel || '',
        aiAllowed: q.aiAllowed !== false,
        aiExpiryTime: q.aiExpiryTime,
        totalStudents: 0,
        correctAnswer: q.correctAnswer,
        submitted,
        waiting: [],
      };
    });

    res.status(200).json(data);
  } catch (err) {
    res.status(500).json({ message: 'Error fetching answers overview', error: err.message });
  }
};

// Get questions for a room (student side). Only released questions are
// returned — staged-but-not-yet-released drafts stay hidden.
export const getQuestions = async (req, res) => {
  try {
    const { roomId } = req.params;
    const { lessonName } = req.query;
    const filter = { roomId, released: true };
    if (lessonName !== undefined) filter.lessonName = lessonName;
    const questions = await ClassworkModel.find(filter).select('-submitted -correctAnswer');
    res.status(200).json(questions);
  } catch (err) {
    res.status(500).json({ message: 'Error fetching questions', error: err.message });
  }
};

// Update an existing classwork question. Intended for the staged (pre-lesson)
// editor — refuses to mutate a question that has already been released so we
// don't change the wording out from under students who are mid-answer.
export const updateStagedQuestion = async (req, res) => {
  try {
    const { questionId } = req.params;
    const patch = req.body?.question ? JSON.parse(req.body.question) : (req.body || {});
    const existing = await ClassworkModel.findOne({ id: questionId });
    if (!existing) {
      return res.status(404).json({ message: 'Question not found' });
    }
    if (existing.released) {
      return res.status(409).json({ message: 'Released questions cannot be edited' });
    }
    const editable = [
      'label', 'title', 'question', 'format', 'formatLabel',
      'options', 'blanks', 'maxLength', 'correctAnswer',
      'expiryTime', 'aiAllowed', 'aiExpiryTime', 'maxOutputTokens',
    ];
    for (const key of editable) {
      if (patch[key] !== undefined) existing[key] = patch[key];
    }
    if (existing.aiAllowed && existing.aiExpiryTime == null) {
      existing.aiExpiryTime = existing.expiryTime;
    }
    if (req.file) {
      existing.image = req.file.location;
    } else if (patch.removeImage === true) {
      existing.image = undefined;
    }
    await existing.save();
    res.status(200).json(existing.toObject());
  } catch (err) {
    console.error('Error in updateStagedQuestion:', err);
    res.status(500).json({ message: 'Error updating question', error: err.message });
  }
};

// Get the full queue for a room (teacher side) — includes both released
// questions and staged drafts so the teacher can manage their lineup.
export const getStagedQuestions = async (req, res) => {
  try {
    const { roomId } = req.params;
    const { lessonName } = req.query;
    const filter = { roomId };
    if (lessonName !== undefined) filter.lessonName = lessonName;
    const questions = await ClassworkModel.find(filter)
      .select('-submitted')
      .sort({ createdAt: 1 });
    res.status(200).json(questions);
  } catch (err) {
    res.status(500).json({ message: 'Error fetching staged questions', error: err.message });
  }
};

