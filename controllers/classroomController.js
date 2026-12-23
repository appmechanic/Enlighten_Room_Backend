// controllers/classroomController.js
import mongoose from "mongoose";
import Classroom from "../models/classroomModel.js";
import Student from "../models/studentModel.js";
import Teacher from "../models/teacherModel.js";
import Session from "../models/SessionModel.js";
import Lesson from "../models/LessonModel.js";
import ClassworkModel from "../models/ClassworkModel.js";
import User from "../models/user.js";
import { getEffectivePlanLimits } from "../utils/teacherUsage.js";

export const createClassroom = async (req, res) => {
  try {
    const {
      teacherId,
      studentIds,
      dateTime,
      frequency,
      durationInWeeks = 4,
      classroom_prompt,
    } = req.body;

    // if(teacherId||studentIds ||dateTime ||frequency)

    if (!mongoose.Types.ObjectId.isValid(teacherId)) {
      return res.status(400).json({ error: "Invalid teacher ID format" });
    }

    // ✅ Correct findById usage
    const teacherExists = await User.findOne({
      _id: teacherId,
      userRole: "teacher",
    });
    if (!teacherExists) {
      return res.status(400).json({ error: "Teacher not found" });
    }

    // Task 11 follow-up (Dolly, 2026-12): enforce maxClassrooms per teacher.
    // getEffectivePlanLimits auto-routes group teachers through the group
    // admin's plan (and leaves individual teachers on their own plan), so
    // one call covers both audiences. null/undefined cap means unlimited.
    // Counted per owning teacher so each group teacher gets their own
    // bucket against the plan — same semantics as Francis's monthly
    // consumables answer in Task 11.
    const planLimits = await getEffectivePlanLimits(teacherId);
    const classroomCap = planLimits?.maxClassrooms;
    if (classroomCap != null) {
      const currentCount = await Classroom.countDocuments({ teacherId });
      if (currentCount >= Number(classroomCap)) {
        return res.status(402).json({
          error: "LIMIT_REACHED",
          dimension: "maxClassrooms",
          limit: Number(classroomCap),
          current: currentCount,
          message: `You've reached your plan's classroom limit (${currentCount}/${classroomCap}). Delete an unused classroom or ask your admin to upgrade the plan.`,
        });
      }
    }

    // Check if all student IDs exist
    const students = await User.find({
      _id: { $in: studentIds },
      userRole: "student",
    });
    // if (students.length !== studentIds.length) {
    //   return res.status(400).json({ error: "One or more students not found" });
    // }
    // Legacy: when a frequency was provided, derive an expiry from it.
    // Now that frequency/duration are optional, fall back to the client's
    // lastDate (already validated in the form) if frequency is absent.
    const startDate = new Date(dateTime);
    let expiryDateTime = new Date(startDate);

    if (frequency === "daily") {
      expiryDateTime.setDate(expiryDateTime.getDate() + durationInWeeks * 7);
    } else if (frequency === "weekly") {
      expiryDateTime.setDate(expiryDateTime.getDate() + durationInWeeks * 7);
    } else if (frequency === "monthly") {
      expiryDateTime.setMonth(
        expiryDateTime.getMonth() + Math.ceil(durationInWeeks / 4)
      );
    } else if (req.body?.lastDate) {
      expiryDateTime = new Date(req.body.lastDate);
    }

    const classroomData = {
      ...req.body,
      expiryDateTime,
    };

    const classroom = new Classroom(classroomData);
    const saved = await classroom.save();

    // Populate teacher and students after saving
    const populated = await Classroom.findById(saved._id)
      .populate({
        path: "teacherId",
        model: "User",
        select: "firstName lastName email userName",
      })
      .populate({
        path: "studentIds",
        model: "User",
        match: { userRole: "student" },
        select: "firstName lastName email userName",
      });
    res.status(201).json(populated);
  } catch (err) {
    res
      .status(500)
      .json({ error: "Failed to create classroom", details: err.message });
  }
};

export const getClassrooms = async (req, res) => {
  try {
    const classrooms = await Classroom.find();

    res.status(200).json(classrooms);
  } catch (err) {
    res
      .status(500)
      .json({ error: "Failed to fetch classrooms", details: err.message });
  }
};

export const getClassroomById = async (req, res) => {
  try {
    // Populate studentIds with parentId
    const classroom = await Classroom.findById(req.params.id)
      .populate("subject")
      .populate({
        path: "studentIds",
        select: "firstName lastName email userName parentId",
        populate: {
          path: "parentId",
          select: "email",
        },
      })
      .populate("teacherId", "firstName lastName email username");

    if (!classroom)
      return res.status(404).json({ error: "Classroom not found" });

    // Map studentIds to include parentEmail
    const studentsWithParentEmail = classroom.studentIds.map((student) => {
      let parentEmail = null;
      if (student.parentId && student.parentId.email) {
        parentEmail = student.parentId.email;
      }
      return {
        _id: student._id,
        firstName: student.firstName,
        lastName: student.lastName,
        email: student.email,
        userName: student.userName,
        parentEmail,
      };
    });

    // Return classroom with students including parentEmail
    const classroomObj = classroom.toObject();
    classroomObj.studentIds = studentsWithParentEmail;
    res.status(200).json(classroomObj);
  } catch (err) {
    res
      .status(500)
      .json({ error: "Failed to get classroom", details: err.message });
  }
};
export const getTeacherAddedClassrooms = async (req, res) => {
  try {
    const { teacherId } = req.params; // this is actually the userId

    // Step 1: Find the teacher using the userId (teacherId in classroom)
    const teacher = await User.findOne({ _id: teacherId, userRole: "teacher" });
    if (!teacher) {
      return res.status(404).json({ error: "Teacher not found" });
    }

    // Step 2: Find classrooms where teacherId equals the userId
    const classrooms = await Classroom.find({ teacherId })
      .populate({
        path: "teacherId",
        model: "User",
        select: "image firstName lastName email phone ",
      })
      .populate({
        path: "studentIds",
        model: "User",
        match: { userRole: "student" },
        select:
          "firstName lastName email userName age country city language createdAt settings",
      })
      .populate("subject", "name code")
      .populate("sessions", "sessionDate topic notes sessionUrl");

    if (!classrooms || classrooms.length === 0) {
      return res
        .status(404)
        .json({ error: "No classrooms found for this teacher" });
    }

    res.status(200).json(classrooms);
  } catch (err) {
    res
      .status(500)
      .json({ error: "Failed to get classroom", details: err.message });
  }
};

export const updateClassroom = async (req, res) => {
  try {
    const updated = await Classroom.findByIdAndUpdate(req.params.id, req.body, {
      new: true,
    });
    if (!updated) return res.status(404).json({ error: "Classroom not found" });
    res.status(200).json(updated);
  } catch (err) {
    res
      .status(500)
      .json({ error: "Failed to update classroom", details: err.message });
  }
};

export const deleteClassroom = async (req, res) => {
  try {
    const deleted = await Classroom.findByIdAndDelete(req.params.id);
    if (!deleted) return res.status(404).json({ error: "Classroom not found" });
    res.status(200).json({ message: "Classroom deleted successfully" });
  } catch (err) {
    res
      .status(500)
      .json({ error: "Failed to delete classroom", details: err.message });
  }
};

// Remove the teacher from the classroom (set to null)
export const removeTeacher = async (req, res) => {
  try {
    const { id } = req.params;

    const updated = await Classroom.findByIdAndUpdate(
      id,
      { $unset: { teacherId: "" } },
      { new: true }
    )
      .populate("teacherId")
      .populate("studentIds");

    if (!updated) return res.status(404).json({ error: "Classroom not found" });
    res.status(200).json(updated);
  } catch (err) {
    res
      .status(500)
      .json({ error: "Failed to remove teacher", details: err.message });
  }
};

export const addStudentsToClassroom = async (req, res) => {
  try {
    const classroomId = req.params.id;
    const { studentIds } = req.body;

    if (!Array.isArray(studentIds) || studentIds.length === 0) {
      return res.status(400).json({ error: "studentIds array is required" });
    }

    // Validate student existence
    const existingStudents = await User.find({
      _id: { $in: studentIds },
      userRole: "student",
    });
    if (existingStudents.length !== studentIds.length) {
      return res.status(404).json({ error: "One or more students not found" });
    }

    // Fetch classroom
    const classroom = await Classroom.findById(classroomId);
    if (!classroom) {
      return res.status(404).json({ error: "Classroom not found" });
    }

    // Identify already added students
    const alreadyAdded = studentIds.filter((id) =>
      classroom.studentIds.map((sid) => sid.toString()).includes(id)
    );

    if (alreadyAdded.length > 0) {
      return res.status(400).json({
        error: "Some students are already in the classroom",
        alreadyAdded,
      });
    }

    // Add new students
    classroom.studentIds.push(...studentIds);
    await classroom.save();

    // Populate student details
    const populatedClassroom = await Classroom.findById(classroomId)
      .populate({
        path: "studentIds",
        model: "User",
        match: { userRole: "student" },
        select: "firstName lastName email userName",
      })
      .populate({
        path: "teacherId",
        model: "User",
        select: "firstName lastName email userName",
      })
      .populate("subject", "name code");

    res.status(200).json(populatedClassroom);
  } catch (err) {
    res.status(500).json({
      error: "Failed to add students",
      details: err.message,
    });
  }
};

// ➖ Remove Students from Classroom
export const removeStudentsFromClassroom = async (req, res) => {
  try {
    const classroomId = req.params.id;
    const { studentIds } = req.body;

    if (!Array.isArray(studentIds) || studentIds.length === 0) {
      return res.status(400).json({ error: "studentIds array is required" });
    }

    const classroom = await Classroom.findById(classroomId);
    if (!classroom) {
      return res.status(404).json({ error: "Classroom not found" });
    }

    // Remove student IDs
    classroom.studentIds = classroom.studentIds.filter(
      (id) => !studentIds.includes(id.toString())
    );

    await classroom.save();
    res
      .status(200)
      .json({ success: true, message: "Students removed successfully" });
  } catch (err) {
    res
      .status(500)
      .json({ error: "Failed to remove students", details: err.message });
  }
};

export const updateClassroomSettings = async (req, res) => {
  try {
    const classroomId = req.params.id;
    const settings = req.body;

    // Validate classroom exists
    const classroom = await Classroom.findById(classroomId);
    if (!classroom) {
      return res.status(404).json({ error: "Classroom not found" });
    }

    // Allowed settings keys
    const allowedFields = [
      "screenLocked",
      "sendReport",
      "saveMaterials",
      "reminders",
      "room",
      "online",
      "resources",
    ];

    // Filter only valid keys
    const filteredSettings = {};
    for (const key of allowedFields) {
      if (settings.hasOwnProperty(key)) {
        filteredSettings[key] = settings[key];
      }
    }
    // Update only the provided settings
    classroom.settings = {
      ...classroom.settings,
      ...filteredSettings,
    };

    // scope (Grade/Year) is a top-level classroom field, not part of settings
    if (settings.hasOwnProperty("scope")) {
      classroom.scope = settings.scope;
    }

    const updated = await classroom.save();
    res.status(200).json({
      message: "Settings updated successfully",
      settings: updated.settings,
    });
  } catch (err) {
    res.status(500).json({
      error: "Failed to update settings",
      details: err.message,
    });
  }
};

export const updateClassSchedule = async (req, res) => {
  try {
    const classroomId = req.params.id;
    const { dateTime, frequency, duration, lastDate } = req.body;
    if (!dateTime || !lastDate) {
      return res.status(400).json({
        error: "dateTime and lastDate are required",
      });
    }
    const classroom = await Classroom.findById(classroomId);
    if (!classroom) {
      return res.status(404).json({ error: "Classroom not found" });
    }
    classroom.dateTime = new Date(dateTime);
    if (frequency !== undefined) classroom.frequency = frequency;
    if (duration !== undefined) classroom.duration = duration;
    classroom.lastDate = new Date(lastDate);

    const updated = await classroom.save();
    res
      .status(200)
      .json({ message: "Class schedule updated", classroom: updated });
  } catch (error) {
    res
      .status(500)
      .json({ error: "Failed to update class schedule", details: err.message });
  }
};

export const updateClassroomRemarks = async (req, res) => {
  try {
    const classroomId = req.params.id;
    const { remarks, scope } = req.body;

    if (!remarks || !scope) {
      return res.status(400).json({
        error: "Both 'remarks' and 'scope' fields are required",
      });
    }

    const classroom = await Classroom.findById(classroomId);
    if (!classroom) {
      return res.status(404).json({ error: "Classroom not found" });
    }

    classroom.remarks = remarks;
    classroom.scope = scope;

    const updated = await classroom.save();
    res
      .status(200)
      .json({ message: "Classroom remarks updated", classroom: updated });
  } catch (err) {
    res.status(500).json({
      error: "Failed to update classroom remarks",
      details: err.message,
    });
  }
};

// Compute the first occurrence Date from slots/repeat/windowStart.
// slots: [{ weekday:0-6, time:"HH:MM" }], repeat: none|daily|weekly|monthly.
const firstOccurrenceFromSlots = (slots, repeat, windowStart) => {
  if (!Array.isArray(slots) || slots.length === 0) return null;
  const start = new Date(windowStart);
  if (Number.isNaN(start.getTime())) return null;

  const candidates = [];
  slots.forEach((slot) => {
    const [hh, mm] = String(slot.time || "").split(":").map(Number);
    if (!Number.isFinite(hh) || !Number.isFinite(mm)) return;
    const wd = Number(slot.weekday);

    if (repeat === "daily") {
      const d = new Date(start);
      d.setHours(hh, mm, 0, 0);
      if (d < start) d.setDate(d.getDate() + 1);
      candidates.push(d);
      return;
    }

    const d = new Date(start);
    d.setHours(hh, mm, 0, 0);
    const dayDiff = (wd - d.getDay() + 7) % 7;
    d.setDate(d.getDate() + dayDiff);
    if (d < start) d.setDate(d.getDate() + 7);
    candidates.push(d);
  });

  if (!candidates.length) return null;
  candidates.sort((a, b) => a - b);
  return candidates[0];
};

export const addClassSession = async (req, res) => {
  const { id: classroomId } = req.params;
  const {
    sessionDate,
    topic,
    notes,
    sessionUrl,
    duration,
    slots,
    repeat,
    untilDate,
    subject,
    subjectCustom,
    instructionLanguage,
    maxOutputTokens,
  } = req.body;

  if (!classroomId) {
    return res.status(400).json({ error: "Classroom ID is required." });
  }
  if (!topic) {
    return res.status(400).json({ error: "topic is required" });
  }

  try {
    const repeatType = ["none", "daily", "weekly", "monthly"].includes(repeat)
      ? repeat
      : "none";
    const hasSlots = Array.isArray(slots) && slots.length > 0;

    // Resolve the first occurrence (sessionDate).
    // Prefer the ISO timestamp from the client — it was computed in the
    // user's local timezone, so we avoid re-interpreting slot HH:MM in
    // the server's timezone (which would drift by the UTC offset).
    let firstDate = null;
    if (sessionDate) {
      const d = new Date(sessionDate);
      if (!Number.isNaN(d.getTime())) firstDate = d;
    }
    if (!firstDate && hasSlots) {
      const classroom = await Classroom.findById(classroomId).select(
        "dateTime",
      );
      const now = new Date();
      const classStart = classroom?.dateTime
        ? new Date(classroom.dateTime)
        : null;
      const windowStart =
        classStart && classStart > now ? classStart : now;
      firstDate = firstOccurrenceFromSlots(slots, repeatType, windowStart);
    }

    if (!firstDate) {
      return res
        .status(400)
        .json({ error: "A valid day/time (slots) or sessionDate is required" });
    }
    if (repeatType !== "none" && !untilDate) {
      return res
        .status(400)
        .json({ error: "untilDate is required for repeating sessions" });
    }

    // Skip duplicate (same classroom + same first-occurrence start time).
    const existing = await Session.findOne({
      classroomId,
      sessionDate: firstDate,
    }).lean();
    if (existing) {
      return res.status(200).json({
        message:
          "No new session created — a session already exists at that start time.",
        sessions: [],
        skipped: 1,
      });
    }

    const doc = {
      classroomId,
      sessionDate: firstDate,
      topic,
      notes,
      sessionUrl,
      ...(subject !== undefined ? { subject } : {}),
      ...(subjectCustom !== undefined ? { subjectCustom } : {}),
      ...(instructionLanguage !== undefined ? { instructionLanguage } : {}),
      ...(maxOutputTokens !== undefined
        ? { maxOutputTokens: Number(maxOutputTokens) }
        : {}),
      ...(duration !== undefined ? { duration } : {}),
      recurrence: {
        type: repeatType,
        slots: hasSlots
          ? slots.map((s) => ({
              weekday: Number(s.weekday),
              time: String(s.time || ""),
            }))
          : [],
        untilDate:
          repeatType === "none"
            ? undefined
            : untilDate
              ? new Date(untilDate)
              : undefined,
      },
    };
    const created = await Session.create(doc);
    return res.status(201).json({ message: "Session created", session: created });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

export const assignStudentsToSession = async (req, res) => {
  const { id } = req.params;
  const { studentIds } = req.body;

  if (!Array.isArray(studentIds)) {
    return res.status(400).json({ error: "studentIds must be an array" });
  }

  try {
    const session = await Session.findById(id);
    if (!session) return res.status(404).json({ error: "Session not found" });

    session.studentIds = studentIds;
    await session.save();

    res
      .status(200)
      .json({ message: "Students assigned successfully", session });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

export const getAllClassSessions = async (req, res) => {
  const { id: classroomId } = req.params;

  if (!classroomId) {
    return res.status(400).json({ error: "Classroom ID is required." });
  }

  try {
    const sessions = await Session.find({ classroomId }).sort({
      sessionDate: -1,
    });

    if (!sessions || sessions.length === 0) {
      return res
        .status(404)
        .json({ error: "No sessions found for this classroom." });
    }

    res.status(200).json({ sessions });
  } catch (err) {
    res
      .status(500)
      .json({ error: "Failed to retrieve sessions", details: err.message });
  }
};

export const getSessionById = async (req, res) => {
  const { sessionId } = req.params;

  if (!sessionId) {
    return res.status(400).json({ error: "Session ID is required." });
  }

  try {
    const session = await Session.findById(sessionId);
    if (!session && session.length === 0) {
      return res.status(404).json({ error: "Session not found." });
    }

    res.status(200).json({ session });
  } catch (err) {
    if (err.name === "CastError") {
      return res.status(400).json({ error: "Invalid session ID format." });
    }
    res
      .status(500)
      .json({ error: "Failed to retrieve session", details: err.message });
  }
};

export const updateSession = async (req, res) => {
  const { sessionId } = req.params;
  const updateData = req.body; // Accept any fields from body

  if (!sessionId) {
    return res.status(400).json({ error: "Session ID is required." });
  }

  if (Object.keys(updateData).length === 0) {
    return res.status(400).json({ error: "No fields to update provided." });
  }

  try {
    // Capture the previous topic BEFORE the update so we can cascade any
    // rename to Lesson.name / Classwork.lessonName. Sessions carry the
    // canonical user-facing title; Lesson/Classwork rows were stamped with
    // whatever topic was set when the lesson started, and without this
    // cascade a topic edit leaves the Session Report picker showing the new
    // name while the underlying rows still key off the old one — the
    // dropdown option matches no classwork and the report renders empty.
    const previousSession = await Session.findById(sessionId).select("topic").lean();
    if (!previousSession) {
      return res.status(404).json({ error: "Session not found." });
    }

    const updatedSession = await Session.findByIdAndUpdate(
      sessionId,
      updateData,
      { new: true, runValidators: true }
    );

    if (!updatedSession) {
      return res.status(404).json({ error: "Session not found." });
    }

    const oldTopic = typeof previousSession.topic === "string" ? previousSession.topic : "";
    const newTopic = typeof updatedSession.topic === "string" ? updatedSession.topic : "";
    const cascadeResult = { lessonsRenamed: 0, classworkRenamed: 0 };
    if (newTopic && oldTopic && newTopic !== oldTopic) {
      // Scope the rename to Lesson docs from THIS session that still carry
      // the old topic as their name. Matching on sessionId + old name (not
      // just sessionId) prevents clobbering historic lessons that were
      // deliberately named differently at start time.
      const affectedLessons = await Lesson.find({
        sessionId,
        name: oldTopic,
      }).select("_id roomId").lean();
      if (affectedLessons.length > 0) {
        const lessonRes = await Lesson.updateMany(
          { sessionId, name: oldTopic },
          { $set: { name: newTopic } }
        );
        cascadeResult.lessonsRenamed = lessonRes?.modifiedCount ?? 0;
        const roomIds = Array.from(
          new Set(affectedLessons.map((l) => l.roomId).filter(Boolean))
        );
        if (roomIds.length > 0) {
          const classworkRes = await ClassworkModel.updateMany(
            { roomId: { $in: roomIds }, lessonName: oldTopic },
            { $set: { lessonName: newTopic } }
          );
          cascadeResult.classworkRenamed = classworkRes?.modifiedCount ?? 0;
        }
      }
    }

    res
      .status(200)
      .json({ message: "Session updated", session: updatedSession, cascade: cascadeResult });
  } catch (err) {
    if (err.name === "CastError") {
      return res.status(400).json({ error: "Invalid session ID format." });
    }
    res
      .status(500)
      .json({ error: "Failed to update session", details: err.message });
  }
};

export const deleteSession = async (req, res) => {
  const { sessionId } = req.params;

  if (!sessionId) {
    return res.status(400).json({ error: "Session ID is required." });
  }

  try {
    const deleted = await Session.findByIdAndDelete(sessionId);
    if (!deleted) {
      return res.status(404).json({ error: "Session not found." });
    }

    res.status(200).json({ message: "Session deleted successfully." });
  } catch (err) {
    if (err.name === "CastError") {
      return res.status(400).json({ error: "Invalid session ID format." });
    }
    res
      .status(500)
      .json({ error: "Failed to delete session", details: err.message });
  }
};

export const getAllSessions = async (req, res) => {
  try {
    const sessions = await Session.find().sort({ sessionDate: -1 });

    res.status(200).json({ sessions });
  } catch (err) {
    console.log(err);
    res.status(500).json({
      error: "Failed to fetch all sessions",
      details: err.message,
    });
  }
};

export const searchSessions = async (req, res) => {
  try {
    const teacherId = req.user._id;
    const { topic, startDate, endDate } = req.query;

    // Step 1: Get all classrooms for this teacher
    const classrooms = await Classroom.find({ teacherId });

    if (!classrooms || classrooms.length === 0) {
      return res.status(404).json({
        success: false,
        error: "No classrooms found for this teacher",
      });
    }

    // Extract ObjectId array
    const classroomIds = classrooms.map(
      (c) => new mongoose.Types.ObjectId(c._id)
    );

    // Step 2: Build session filter
    const filter = {
      classroomId: { $in: classroomIds },
    };

    // Step 3: Apply optional topic filter (case-insensitive)
    if (topic && topic.trim() !== "") {
      filter.topic = { $regex: topic, $options: "i" };
    }

    // Step 4: Apply optional date range filter
    if (startDate || endDate) {
      filter.sessionDate = {};
      if (startDate) {
        const parsedStart = new Date(startDate);
        if (!isNaN(parsedStart)) {
          filter.sessionDate.$gte = parsedStart;
        }
      }
      if (endDate) {
        const parsedEnd = new Date(endDate);
        if (!isNaN(parsedEnd)) {
          filter.sessionDate.$lte = parsedEnd;
        }
      }
    }

    // Step 5: Fetch sessions
    const sessions = await Session.find(filter)
      .populate("classroomId", "subject description")
      .sort({ sessionDate: -1 });

    if (!sessions.length === 0) {
      return res.status(404).json({
        success: false,
        error: "No sessions found for the given criteria",
      });
    }
    res.status(200).json({
      success: true,
      count: sessions.length,
      sessions,
    });
  } catch (err) {
    res.status(500).json({
      error: "Failed to search sessions",
      success: false,
      details: err.message,
    });
  }
};

// get all teacher sessions
export const getAllTeacherSessions = async (req, res) => {
  try {
    const teacherId = req.user._id;

    // Step 1: Find all classrooms of the teacher
    const classrooms = await Classroom.find({ teacherId });

    if (!classrooms || classrooms.length === 0) {
      return res
        .status(404)
        .json({ error: "No classrooms found for this teacher" });
    }

    // Step 2: Extract classroom IDs
    const classroomIds = classrooms.map((classroom) => classroom._id);

    // Step 3: Find all sessions for those classroom IDs
    const sessions = await Session.find({ classroomId: { $in: classroomIds } })
      .populate("classroomId") // optional populate
      .sort({ sessionDate: -1 });

    res.status(200).json({ success: true, sessions });
  } catch (err) {
    res.status(500).json({
      error: "Failed to get sessions",
      details: err.message,
    });
  }
};

export const getClassroomStudents = async (req, res) => {
  const { id: classroomId } = req.params;

  // ✅ Validate classroomId
  if (!classroomId || !mongoose.Types.ObjectId.isValid(classroomId)) {
    return res.status(400).json({ error: "Valid Classroom ID is required." });
  }

  try {
    // ✅ Fetch classroom with student population
    const classroom = await Classroom.findById(classroomId).populate({
      path: "studentIds",
      select:
        "firstName lastName email userName age country city language createdAt settings userRole",
    });

    // ✅ Check if classroom exists
    if (!classroom) {
      return res.status(404).json({ error: "Classroom not found." });
    }

    // ✅ Handle case where no students are linked
    if (!classroom.studentIds || classroom.studentIds.length === 0) {
      return res
        .status(404)
        .json({ error: "No students found in this classroom." });
    }

    // ✅ Filter to only include students with userRole: "student"
    const validStudents = classroom.studentIds.filter(
      (student) => student.userRole === "student"
    );

    if (validStudents.length === 0) {
      return res
        .status(404)
        .json({ error: "No valid student users found in this classroom." });
    }

    // ✅ Return successful response
    return res.status(200).json({ students: validStudents });
  } catch (err) {
    console.error("❌ Error fetching students:", err.message);
    res.status(500).json({
      error: "Failed to retrieve students",
      details: err.message,
    });
  }
};

/**
 * Validate Session for User
 * Checks if a session is valid for the given user ID and returns user and session details
 */
export const validateSessionForUser = async (req, res) => {
  try {
    const { sessionId: rawSessionId, userId: rawUserId } = req.params;
    let sessionId = rawSessionId;
    let userId = rawUserId;

    // Validate input
    if (!sessionId || !userId) {
      return res.status(400).json({
        error: "Missing required fields",
        message: "Both sessionId and userId are required in URL parameters",
      });
    }

    // Handle custom IDs - search by custom identifier instead of converting to ObjectId
    let actualSessionId = sessionId;
    let actualUserId = userId;
    
    if (!mongoose.Types.ObjectId.isValid(sessionId)) {
      // Try to find session by sessionUrl or custom identifier
      const sessionByUrl = await Session.findOne({ 
        sessionUrl: { $regex: sessionId, $options: 'i' } 
      });
      if (sessionByUrl) {
        actualSessionId = sessionByUrl._id.toString();
        console.log(`✅ Found session by URL: ${rawSessionId} -> ${actualSessionId}`);
      } else {
        return res.status(400).json({
          error: "Session not found",
          message: `No session found with identifier '${rawSessionId}'`,
          hint: "Make sure the session exists and the identifier is correct"
        });
      }
    }
    
    if (!mongoose.Types.ObjectId.isValid(userId)) {
      // Try to find user by email, username, or other identifier
      const userByIdentifier = await User.findOne({
        $or: [
          { email: userId },
          { username: userId },
          { customId: userId }
        ]
      });
      if (userByIdentifier) {
        actualUserId = userByIdentifier._id.toString();
        console.log(`✅ Found user by identifier: ${rawUserId} -> ${actualUserId}`);
      } else {
        return res.status(400).json({
          error: "User not found", 
          message: `No user found with identifier '${rawUserId}'`,
          hint: "Make sure the user exists and the identifier is correct"
        });
      }
    }

    // Use the found actual IDs
    sessionId = actualSessionId;
    userId = actualUserId;

    // Fetch the session
    const session = await Session.findById(sessionId).populate({
      path: "classroomId",
      populate: [
        {
          path: "teacherId",
          model: "User",
          select: "firstName lastName email",
        },
        {
          path: "studentIds",
          model: "User",
          match: { userRole: "student" },
          select: "firstName lastName email userName",
        },
      ],
    });

    if (!session) {
      return res.status(404).json({
        error: "Session not found",
        message: `Session with ID ${sessionId} does not exist`,
      });
    }

    // Fetch the user
    const user = await User.findById(userId).select("-password");

    if (!user) {
      return res.status(404).json({
        error: "User not found",
        message: `User with ID ${userId} does not exist`,
      });
    }

    // Check if the user is part of the session's classroom
    const classroom = session.classroomId;
    const isTeacher = classroom.teacherId._id.toString() === userId;
    const isStudent = classroom.studentIds.some(
      (student) => student._id.toString() === userId
    );

    if (!isTeacher && !isStudent) {
      return res.status(403).json({
        error: "Access denied",
        message: "User is not part of this session's classroom",
      });
    }

    // Check if session is still valid (not in the past)
    const now = new Date();
    const sessionDate = new Date(session.sessionDate);
    const isExpired = sessionDate < now;

    // Return user and session details
    res.status(200).json({
      valid: !isExpired,
      expired: isExpired,
      userRole: isTeacher ? "teacher" : "student",
      user: {
        id: user._id,
        firstName: user.firstName,
        lastName: user.lastName,
        email: user.email,
        userName: user.userName,
        userRole: user.userRole,
        image: user.image,
      },
      session: {
        id: session._id,
        topic: session.topic,
        sessionDate: session.sessionDate,
        sessionUrl: session.sessionUrl,
        notes: session.notes,
        instructionLanguage: session.instructionLanguage,
        maxOutputTokens: session.maxOutputTokens,
        classroom: {
          id: classroom._id,
          teacherId: classroom.teacherId._id,
          teacherName: `${classroom.teacherId.firstName} ${classroom.teacherId.lastName}`,
          studentCount: classroom.studentIds.length,
        },
        reminders: session.reminders,
      },
    });
  } catch (err) {
    console.error("❌ Error validating session for user:", err.message);
    res.status(500).json({
      error: "Failed to validate session",
      details: err.message,
    });
  }
};

/**
 * Report Off Screen Activity
 * Logs when a student goes off-screen during a session
 */
export const reportOffScreen = async (req, res) => {
  try {
    const { sessionId: rawSessionId, userId: rawUserId } = req.params;
    let sessionId = rawSessionId;
    let userId = rawUserId;

    // Validate input
    if (!sessionId || !userId) {
      return res.status(400).json({
        error: "Missing required fields",
        message: "Both sessionId and userId are required in URL parameters",
      });
    }

    // Handle custom IDs - search by custom identifier
    let actualSessionId = sessionId;
    let actualUserId = userId;
    
    if (!mongoose.Types.ObjectId.isValid(sessionId)) {
      const sessionByUrl = await Session.findOne({ 
        sessionUrl: { $regex: sessionId, $options: 'i' } 
      });
      if (sessionByUrl) {
        actualSessionId = sessionByUrl._id.toString();
        console.log(`✅ Found session by URL: ${rawSessionId} -> ${actualSessionId}`);
      } else {
        return res.status(400).json({
          error: "Session not found",
          message: `No session found with identifier '${rawSessionId}'`
        });
      }
    }
    
    if (!mongoose.Types.ObjectId.isValid(userId)) {
      const userByIdentifier = await User.findOne({
        $or: [
          { email: userId },
          { username: userId },
          { customId: userId }
        ]
      });
      if (userByIdentifier) {
        actualUserId = userByIdentifier._id.toString();
        console.log(`✅ Found user by identifier: ${rawUserId} -> ${actualUserId}`);
      } else {
        return res.status(400).json({
          error: "User not found", 
          message: `No user found with identifier '${rawUserId}'`
        });
      }
    }

    sessionId = actualSessionId;
    userId = actualUserId;

    // Get user details
    const user = await User.findById(userId);
    if (!user) {
      return res.status(404).json({
        error: "User not found",
        message: `User with ID ${userId} does not exist`
      });
    }

    // Verify session exists
    const session = await Session.findById(sessionId);
    if (!session) {
      return res.status(404).json({
        error: "Session not found",
        message: `Session with ID ${sessionId} does not exist`
      });
    }

    // Import and create off-screen report
    const OffScreenReport = (await import("../models/OffScreenReportModel.js")).default;
    
    const report = await OffScreenReport.create({
      sessionId,
      userId,
      userEmail: user.email,
      firstName: user.firstName,
      lastName: user.lastName,
      timestamp: new Date()
    });

    console.log(`📝 Off-screen report created: Session ${sessionId}, User ${user.email}`);

    return res.status(201).json({
      success: true,
      message: "Off-screen activity reported successfully",
      report: {
        id: report._id,
        sessionId: report.sessionId,
        userId: report.userId,
        userEmail: report.userEmail,
        firstName: report.firstName,
        lastName: report.lastName,
        timestamp: report.timestamp
      }
    });

  } catch (err) {
    console.error("❌ Error reporting off-screen activity:", err.message);
    res.status(500).json({
      error: "Failed to report off-screen activity",
      details: err.message,
    });
  }
};
