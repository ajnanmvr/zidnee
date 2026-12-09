import type { Student } from "@repo/schema";
import { FOLLOW_UP_PERIOD_MS, ZID_CONSTANTS } from "@repo/schema";
import { Types } from "mongoose";
import { AppError, ValidationError } from "../../utils/errors.util.js";
import { RoleModel } from "../roles/role.model.js";
import { ReminderService } from "../reminders/reminder.service.js";
import { ActivityService } from "../leads/activity.service.js";
import { type LeadDocument, LeadModel } from "../leads/lead.model.js";
import { BatchModel } from "./batch.model.js";
import { UserModel } from "../users/user.model.js";
import { resolveStudentZid, studentZidConflict } from "./student.identity.js";
import { ZidService } from "../zid/zid.service.js";
import { type StudentDocument, StudentModel } from "./student.model.js";
import { deleteObjectFromUrl } from "../../lib/s3.js";
import {
	type StudentActivityDocument,
	StudentActivityModel,
} from "./student-activity.model.js";
import {
	getStudentProcessTemplate,
	getAdmissionProcessTemplate,
	type StudentProcessDocument,
	type StudentProcessTaskDocument,
	StudentProcessModel,
} from "./student-process.model.js";

const resolveStudentZidPrefix = (courseType?: LeadDocument["courseType"]): string => {
	return courseType === "GROUP"
		? ZID_CONSTANTS.prefixes.groupStudent
		: ZID_CONSTANTS.prefixes.student;
};

const normalizeStudentStatus = (status: unknown): Student["status"] => {
	if (status === "BREAK" || status === "DROPPED") {
		return status;
	}

	return "STUDENT";
};

const hasProfileFieldChange = (payload: Record<string, unknown>) => {
	return [
		"name",
		"phone",
		"email",
		"courseType",
		"level",
		"dateOfBirth",
		"residingCountry",
		"gender",
		"primaryWhatsappNumber",
		"alternateWhatsappNumber",
		"studentInfo",
		"preferredLanguage",
		"preferredSchedule",
		"preferredDays",
		"timeslot",
		"price",
		"hearAboutUs",
		"profilePic",
	].some((key) => payload[key] !== undefined);
};

type StudentListFilters = {
	status?: string;
	courseType?: string;
	/**
	 * When set, restricts results to students whose courseType is one of
	 * these values, regardless of the `courseType` filter above. Used to
	 * enforce course-type-scoped read permissions (e.g. a role that can
	 * only read group-course students).
	 */
	allowedCourseTypes?: string[];
	search?: string;
	sortBy?: string;
	sortOrder?: "asc" | "desc";
	page?: number;
	limit?: number;
	scope?: "mine" | "all";
	userId?: string;
	/** A user id, or "none" for students without one. */
	mentorId?: string;
	/** A user id, or "none" for students without one. */
	counsellorId?: string;
	/**
	 * When set, restricts results to students admitted (converted from a lead)
	 * by this specific user. Used for "my converted leads" views, independent
	 * of the mentor/batch-counsellor based `scope` filter.
	 */
	admittedBy?: string;
	admittedFrom?: string;
	admittedTo?: string;
};

const toDateBounds = (dateValue: string, endOfDay = false): Date | null => {
	const parsed = new Date(dateValue);
	if (Number.isNaN(parsed.getTime())) return null;
	return endOfDay
		? new Date(parsed.getFullYear(), parsed.getMonth(), parsed.getDate(), 23, 59, 59, 999)
		: new Date(parsed.getFullYear(), parsed.getMonth(), parsed.getDate(), 0, 0, 0, 0);
};

export type StudentProcessListItem = {
	id: Types.ObjectId;
	studentId: Types.ObjectId;
	status: Student["status"];
	label: string;
	tasks: Array<{
		key: string;
		label: string;
		completed: boolean;
		completedAt?: Date | null;
	}>;
	archivedAt?: Date | null;
	createdAt: Date;
	updatedAt: Date;
	student: {
		id: Types.ObjectId;
		leadId?: Types.ObjectId;
		zid: string;
		name?: string;
		phone: string;
		primaryWhatsappNumber?: string;
		email: string;
		status: Student["status"];
		courseType?: Student["courseType"];
		level?: string;
		mentorId?: Types.ObjectId;
		batchId?: Types.ObjectId;
		profilePic?: string | null;
		classStartConfirmedAt?: Date | null;
	};
};

const getDefaultStudentFollowUpAt = (source?: Date | null): Date => {
	return source ?? new Date(Date.now() + FOLLOW_UP_PERIOD_MS.student);
};

const getStudentSort = (
	sortBy?: string,
	sortOrder: "asc" | "desc" = "asc",
): Array<[string, 1 | -1]> => {
	const allowed = new Set([
		"nextFollowUpAt",
		"admittedAt",
		"createdAt",
		"name",
		"zid",
	]);
	const effectiveSortBy = allowed.has(sortBy ?? "")
		? sortBy!
		: "nextFollowUpAt";
	return [[effectiveSortBy, sortOrder === "asc" ? 1 : -1]];
};

const getLatestLeadDemo = (lead: LeadDocument) => {
	const demos = lead.demos ?? [];
	return demos.length > 0 ? (demos[demos.length - 1] ?? null) : null;
};

// "Mine" processes = processes of students whose own saved counsellor is me.
const buildMineStudentProcessMatch = async (userId: string) => {
	if (!Types.ObjectId.isValid(userId)) {
		// Match nothing rather than falling back to every process.
		return { _id: { $exists: false } };
	}

	return { "student.counsellorId": new Types.ObjectId(userId) };
};

/**
 * Default counsellor for a student: the mentor's counsellor, else the
 * group's counsellor, else the group mentor's counsellor.
 */
export const resolveDefaultStudentCounsellorId = async (
	mentorId?: string | Types.ObjectId | null,
	batchId?: string | Types.ObjectId | null,
): Promise<Types.ObjectId | undefined> => {
	const counsellorOfMentor = async (id?: string | Types.ObjectId | null) => {
		if (!id || !Types.ObjectId.isValid(String(id))) return undefined;
		const mentor = await UserModel.findById(id)
			.select({ counsellorId: 1 })
			.lean<{ counsellorId?: string } | null>();
		return mentor?.counsellorId && Types.ObjectId.isValid(mentor.counsellorId)
			? new Types.ObjectId(mentor.counsellorId)
			: undefined;
	};

	const fromMentor = await counsellorOfMentor(mentorId);
	if (fromMentor) return fromMentor;

	if (batchId && Types.ObjectId.isValid(String(batchId))) {
		const batch = await BatchModel.findById(batchId)
			.select({ counsellorId: 1, mentorId: 1 })
			.lean<{ counsellorId?: Types.ObjectId; mentorId?: Types.ObjectId } | null>();
		if (batch?.counsellorId) return batch.counsellorId;
		return counsellorOfMentor(batch?.mentorId);
	}

	return undefined;
};

/**
 * Counsellor to save on a student: the chosen one (must be a counsellor),
 * otherwise the default derived from the mentor/group.
 */
const resolveStudentCounsellorId = async (
	chosen: string | undefined,
	mentorId?: string | Types.ObjectId | null,
	batchId?: string | Types.ObjectId | null,
): Promise<Types.ObjectId | undefined> => {
	if (!chosen) {
		return resolveDefaultStudentCounsellorId(mentorId, batchId);
	}
	if (!Types.ObjectId.isValid(chosen)) {
		throw new ValidationError({ counsellorId: ["Invalid counsellor"] });
	}
	const [user, counsellorRoleIds] = await Promise.all([
		UserModel.findById(chosen).select({ roleIds: 1 }).lean<{ roleIds?: string[] } | null>(),
		RoleModel.find({ type: "counsellor" }).distinct("_id"),
	]);
	const roleIds = new Set(counsellorRoleIds.map(String));
	if (!user?.roleIds?.some((id) => roleIds.has(String(id)))) {
		throw new ValidationError({ counsellorId: ["Selected user is not a counsellor"] });
	}
	return new Types.ObjectId(chosen);
};

const assessmentFieldByType = {
	oral: "oralAssessmentDone",
	written: "writtenAssessmentDone",
	level: "levelAssessmentDone",
} as const;

type AssessmentType = keyof typeof assessmentFieldByType;

const toStudent = (doc: StudentDocument): Student => {
	return {
		id: doc._id.toString(),
		zid: doc.zid,
		leadId: doc.leadId.toString(),
		name: doc.name,
		phone: doc.phone,
		email: doc.email,
		courseType: doc.courseType,
		level: doc.level,
		admittedBy: doc.admittedBy.toString(),
		dateOfBirth: doc.dateOfBirth,
		residingCountry: doc.residingCountry,
		gender: doc.gender,
		primaryWhatsappNumber: doc.primaryWhatsappNumber,
		alternateWhatsappNumber: doc.alternateWhatsappNumber,
		profilePic: doc.profilePic,
		studentInfo: doc.studentInfo,
		preferredLanguage: doc.preferredLanguage,
		preferredSchedule: doc.preferredSchedule,
		preferredDays: doc.preferredDays ?? [],
		timeslot: doc.timeslot,
		price: doc.price,
		admissionFee: doc.admissionFee,
		hearAboutUs: doc.hearAboutUs,
		mentorId: doc.mentorId?.toString(),
		counsellorId: doc.counsellorId?.toString(),
		batchId: doc.batchId?.toString(),
		processId: doc.processId?.toString(),
		processLabel: doc.processLabel,
		inactiveFrom: doc.inactiveFrom,
		inactiveUntil: doc.inactiveUntil,
	dropReason: doc.dropReason,
		oralAssessmentDone: doc.oralAssessmentDone ?? false,
		writtenAssessmentDone: doc.writtenAssessmentDone ?? false,
		levelAssessmentDone: doc.levelAssessmentDone ?? false,
		nextFollowUpAt: doc.nextFollowUpAt,
		customNextFollowUpAt: doc.customNextFollowUpAt,
		status: doc.status,
		classStartConfirmedAt: doc.classStartConfirmedAt ?? undefined,
		classStarted: doc.classStarted ?? false,
		admittedAt: doc.admittedAt,
		createdAt: doc.createdAt,
		updatedAt: doc.updatedAt,
	};
};

// Creates the student, turning a duplicate-ZID race into a resolvable conflict.
const createStudentWithZid = async (
	prefix: string,
	data: Record<string, unknown> & { zid: string },
) => {
	try {
		return await StudentModel.create(data);
	} catch (error) {
		if (
			ZidService.isDuplicateKeyError(error) &&
			(error as { keyPattern?: Record<string, unknown> }).keyPattern?.zid
		) {
			throw await studentZidConflict(prefix, data.zid);
		}
		throw error;
	}
};

const logStudentActivity = async (params: {
	studentId: string;
	type:
		| "CREATED"
		| "UPDATED"
		| "ASSESSMENT_UPDATED"
		| "FOLLOW_UP_POSTPONED"
		| "FOLLOW_UP_RECORDED"
		| "FOLLOW_UP_SESSION"
		| "STATUS_CHANGED"
		| "PROCESS_LINKED"
		| "PROCESS_UPDATED"
		| "DELETED";
	performedBy: string;
	description: string;
	oldValue?: Record<string, unknown>;
	newValue?: Record<string, unknown>;
	note?: string;
}) => {
	return StudentActivityModel.create({
		studentId: params.studentId,
		type: params.type,
		performedBy: params.performedBy,
		description: params.description,
		oldValue: params.oldValue,
		newValue: params.newValue,
		note: params.note,
	});
};

const syncStudentProcess = async (
	studentId: string,
	explicitTemplate?: { label: string; tasks: StudentProcessTaskDocument[] },
): Promise<StudentDocument | null> => {
	const student = await StudentModel.findById(
		studentId,
	).lean<StudentDocument | null>();
	if (!student) {
		return null;
	}

	// Do not create or maintain a student process for BREAK status. Remove any
	// existing linked process and clear the student's process fields.
	if (student.status === "BREAK") {
		await StudentProcessModel.findOneAndDelete({ studentId: student._id }).exec();
		await StudentModel.findByIdAndUpdate(
			student._id,
			{ $unset: { processId: 1, processLabel: 1 } },
			{ returnDocument: "after" },
		).exec();
		return student;
	}

	const template = explicitTemplate ?? getStudentProcessTemplate(student.status);

	// Only reset task completions when there's a genuine reason to do so:
	// an explicit template (admission/drop flow), no existing process, or a status change.
	const priorProcess = await StudentProcessModel.findOne(
		{ studentId: student._id },
		{ status: 1 },
	).lean<Pick<StudentProcessDocument, "status"> | null>();

	const shouldResetTasks =
		Boolean(explicitTemplate) ||
		!priorProcess ||
		priorProcess.status !== student.status;

	const process = await StudentProcessModel.findOneAndUpdate(
		{ studentId: student._id },
		{
			$set: {
				status: student.status,
				label: template.label,
				...(shouldResetTasks ? { tasks: template.tasks } : {}),
			},
			$setOnInsert: {
				studentId: student._id,
			},
		},
		{ new: true, upsert: true },
	).lean<StudentProcessDocument | null>();

	if (!process) {
		return student;
	}

	const updatedStudent = await StudentModel.findByIdAndUpdate(
		student._id,
		{
			$set: {
				processId: process._id,
				processLabel: process.label,
			},
		},
		{ returnDocument: "after" },
	).lean<StudentDocument | null>();

	return updatedStudent ?? student;
};

export const StudentService = {
	findById: async (studentId: string): Promise<Student | null> => {
		if (!Types.ObjectId.isValid(studentId)) return null;
		const doc = await StudentModel.findById(studentId).lean<StudentDocument | null>();
		return doc ? toStudent(doc) : null;
	},

	listStudents: async (
		filters: StudentListFilters = {},
	): Promise<{ students: Student[]; total: number }> => {
		const query: Record<string, unknown> = {};
		// "Mine" = students whose own saved counsellor is me.
		if (filters.scope === "mine" && filters.userId && Types.ObjectId.isValid(filters.userId)) {
			query.counsellorId = new Types.ObjectId(filters.userId);
		}

		// Explicit mentor / counsellor filters ("none" = not set).
		for (const field of ["mentorId", "counsellorId"] as const) {
			const value = filters[field];
			if (value === "none") {
				query[field] = null;
			} else if (value && Types.ObjectId.isValid(value)) {
				query[field] = new Types.ObjectId(value);
			}
		}

		if (filters.status) {
			query.status = filters.status;
		}

		if (filters.courseType) {
			query.courseType = filters.courseType;
		}

		if (filters.admittedBy && Types.ObjectId.isValid(filters.admittedBy)) {
			query.admittedBy = new Types.ObjectId(filters.admittedBy);
		}

		if (filters.admittedFrom || filters.admittedTo) {
			const admittedAt: Record<string, Date> = {};
			if (filters.admittedFrom) {
				const from = toDateBounds(filters.admittedFrom, false);
				if (from) admittedAt.$gte = from;
			}
			if (filters.admittedTo) {
				const to = toDateBounds(filters.admittedTo, true);
				if (to) admittedAt.$lte = to;
			}
			if (Object.keys(admittedAt).length > 0) {
				query.admittedAt = admittedAt;
			}
		}

		if (filters.allowedCourseTypes && filters.allowedCourseTypes.length > 0) {
			if (typeof query.courseType === "string") {
				if (!filters.allowedCourseTypes.includes(query.courseType)) {
					query.courseType = { $in: [] };
				}
			} else {
				// Students without a course type are individual (ZID) by default.
				query.courseType = {
					$in: filters.allowedCourseTypes.includes("INDIVIDUAL")
						? [...filters.allowedCourseTypes, null]
						: filters.allowedCourseTypes,
				};
			}
		}

		if (filters.search?.trim()) {
			const search = filters.search.trim();
			const searchOr = [
				{ name: { $regex: search, $options: "i" } },
				{ phone: { $regex: search, $options: "i" } },
				{ email: { $regex: search, $options: "i" } },
				{ zid: { $regex: search, $options: "i" } },
				{ processLabel: { $regex: search, $options: "i" } },
			];

			if (Array.isArray(query.$or)) {
				query.$and = [{ $or: query.$or }, { $or: searchOr }];
				delete query.$or;
			} else {
				query.$or = searchOr;
			}
		}

		const [students, total] = await Promise.all([
			StudentModel.find(query)
				.sort(getStudentSort(filters.sortBy, filters.sortOrder))
				.skip(filters.page && filters.limit ? (filters.page - 1) * filters.limit : 0)
				.limit(filters.limit && filters.limit > 0 ? filters.limit : 0)
				.lean<StudentDocument[]>(),
			StudentModel.countDocuments(query),
		]);

		// Batch-enrich admissionFee from the linked lead for students that don't
		// have it stored on their own document (i.e. admitted before this field existed).
		const needFee = students.filter((s) => (s as any).admissionFee == null && s.leadId);
		const leadFeeMap = new Map<string, number>();
		if (needFee.length > 0) {
			const leads = await LeadModel.find(
				{ _id: { $in: needFee.map((s) => s.leadId) }, admissionFee: { $exists: true, $ne: null } },
			).select("admissionFee").lean<Array<{ _id: Types.ObjectId; admissionFee?: number }>>();
			for (const lead of leads) {
				if (lead.admissionFee != null) {
					leadFeeMap.set(lead._id.toString(), lead.admissionFee);
				}
			}
		}

		return {
			total,
			students: students.map((doc) => {
				const s = toStudent(doc);
				if (s.admissionFee == null && s.leadId) {
					const feeFromLead = leadFeeMap.get(s.leadId);
					if (feeFromLead != null) return { ...s, admissionFee: feeFromLead };
				}
				return s;
			}),
		};
	},

	listStudentProcesses: async (filters: { scope?: "mine" | "all"; userId?: string } = {}): Promise<StudentProcessListItem[]> => {
		const mineMatch =
			filters.scope === "mine" && filters.userId
				? await buildMineStudentProcessMatch(filters.userId)
				: null;
		const raw = await StudentProcessModel.aggregate<unknown>([
			{
				$match: {
					$or: [{ archivedAt: null }, { archivedAt: { $exists: false } }],
				},
			},
			{
				$lookup: {
					from: StudentModel.collection.name,
					localField: "studentId",
					foreignField: "_id",
					as: "student",
				},
			},
			{
				$unwind: "$student",
			},
			{
				$lookup: {
					from: BatchModel.collection.name,
					localField: "student.batchId",
					foreignField: "_id",
					as: "batch",
				},
			},
			{
				$unwind: {
					path: "$batch",
					preserveNullAndEmptyArrays: true,
				},
			},
			...(mineMatch ? [{ $match: mineMatch }] : []),
			{
				$sort: {
					updatedAt: -1,
				},
			},
		])
		// Normalize aggregation result: map MongoDB's `_id` fields to `id` so
		// controller code can safely call `.toString()` on expected fields.
		const processes = (raw as any[]).map((p) => ({
			id: p._id,
			studentId: p.studentId,
			status: normalizeStudentStatus(p.student?.status ?? p.status),
			label: p.label,
			tasks: p.tasks ?? [],
			archivedAt: p.archivedAt ?? null,
			createdAt: p.createdAt,
			updatedAt: p.updatedAt,
			student: {
				id: p.student?._id,
				leadId: p.student?.leadId,
				zid: p.student?.zid,
				name: p.student?.name,
				phone: p.student?.phone,
				primaryWhatsappNumber: p.student?.primaryWhatsappNumber,
				email: p.student?.email,
				status: p.student?.status,
				courseType: p.student?.courseType,
				level: p.student?.level,
				mentorId: p.student?.mentorId,
				batchId: p.student?.batchId,
			},
		} as StudentProcessListItem));

		return processes;
	},

	listStudentProcessHistory: async (filters: { scope?: "mine" | "all"; userId?: string } = {}): Promise<StudentProcessListItem[]> => {
		const mineMatch =
			filters.scope === "mine" && filters.userId
				? await buildMineStudentProcessMatch(filters.userId)
				: null;
		const raw = await StudentProcessModel.aggregate<unknown>([
			{
				$match: {
					archivedAt: { $ne: null },
				},
			},
			{
				$lookup: {
					from: StudentModel.collection.name,
					localField: "studentId",
					foreignField: "_id",
					as: "student",
				},
			},
			{
				$unwind: "$student",
			},
			{
				$lookup: {
					from: BatchModel.collection.name,
					localField: "student.batchId",
					foreignField: "_id",
					as: "batch",
				},
			},
			{
				$unwind: {
					path: "$batch",
					preserveNullAndEmptyArrays: true,
				},
			},
			...(mineMatch ? [{ $match: mineMatch }] : []),
			{
				$sort: {
					archivedAt: -1,
				},
			},
		]);

		return (raw as any[]).map((p) => ({
			id: p._id,
			studentId: p.studentId,
			status: normalizeStudentStatus(p.student?.status ?? p.status),
			label: p.label,
			tasks: p.tasks ?? [],
			archivedAt: p.archivedAt ?? null,
			createdAt: p.createdAt,
			updatedAt: p.updatedAt,
			student: {
				id: p.student?._id,
				leadId: p.student?.leadId,
				zid: p.student?.zid,
				name: p.student?.name,
				phone: p.student?.phone,
				primaryWhatsappNumber: p.student?.primaryWhatsappNumber,
				email: p.student?.email,
				status: p.student?.status,
				courseType: p.student?.courseType,
				level: p.student?.level,
				mentorId: p.student?.mentorId,
				batchId: p.student?.batchId,
			},
		} as StudentProcessListItem));
	},

	getStudentProcessById: async (processId: string): Promise<StudentProcessListItem | null> => {
		const objectId = Types.ObjectId.isValid(processId)
			? new Types.ObjectId(processId)
			: null;
		if (!objectId) return null;

		const raw = await StudentProcessModel.aggregate<unknown>([
			{ $match: { _id: objectId } },
			{
				$lookup: {
					from: StudentModel.collection.name,
					localField: "studentId",
					foreignField: "_id",
					as: "student",
				},
			},
			{ $unwind: "$student" },
		]);

		if (!raw || (raw as any[]).length === 0) return null;

		const p = (raw as any[])[0];
		return {
			id: p._id,
			studentId: p.studentId,
			status: normalizeStudentStatus(p.student?.status ?? p.status),
			label: p.label,
			tasks: p.tasks ?? [],
			archivedAt: p.archivedAt ?? null,
			createdAt: p.createdAt,
			updatedAt: p.updatedAt,
			student: {
				id: p.student?._id,
				leadId: p.student?.leadId,
				zid: p.student?.zid,
				name: p.student?.name,
				phone: p.student?.phone,
				primaryWhatsappNumber: p.student?.primaryWhatsappNumber,
				email: p.student?.email,
				status: p.student?.status,
				courseType: p.student?.courseType,
				level: p.student?.level,
				mentorId: p.student?.mentorId,
				batchId: p.student?.batchId,
				profilePic: p.student?.profilePic ?? null,
				classStartConfirmedAt: p.student?.classStartConfirmedAt ?? null,
			},
		};
	},

	markProcessTaskCompleted: async (processId: string, taskKey: string) => {
		const objectId = Types.ObjectId.isValid(processId)
			? new Types.ObjectId(processId)
			: null;
		if (!objectId) return null;

		// Update the matching task in-place
		await StudentProcessModel.findOneAndUpdate(
			{ _id: objectId },
			{
				$set: {
					"tasks.$[t].completed": true,
					"tasks.$[t].completedAt": new Date(),
				},
			},
			{ arrayFilters: [{ "t.key": taskKey }], new: true },
		).exec();

		// return the updated mapped process
		return await StudentService.getStudentProcessById(processId);
	},

	setProcessTaskCompletion: async (processId: string, taskKey: string, completed: boolean) => {
		const objectId = Types.ObjectId.isValid(processId)
			? new Types.ObjectId(processId)
			: null;
		if (!objectId) return null;

		await StudentProcessModel.findOneAndUpdate(
			{ _id: objectId },
			{
				$set: {
					"tasks.$[t].completed": completed,
					"tasks.$[t].completedAt": completed ? new Date() : null,
				},
			},
			{ arrayFilters: [{ "t.key": taskKey }], new: true },
		).exec();

		return await StudentService.getStudentProcessById(processId);
	},

	completeStudentProcess: async (processId: string, performedBy: string): Promise<boolean> => {
		const objectId = Types.ObjectId.isValid(processId)
			? new Types.ObjectId(processId)
			: null;
		if (!objectId) return false;

		const existingProcess = await StudentProcessModel.findById(objectId).lean<StudentProcessDocument | null>();
		if (!existingProcess) {
			return false;
		}

		const hasIncompleteTasks = (existingProcess.tasks ?? []).some((task) => !task.completed);
		if (hasIncompleteTasks) {
			throw new AppError(400, "Complete all tasks before marking the process as completed");
		}

		await StudentModel.findByIdAndUpdate(
			existingProcess.studentId,
			{
				$unset: {
					processId: 1,
					processLabel: 1,
				},
			},
			{ returnDocument: "after" },
		).exec();

		await StudentProcessModel.findByIdAndUpdate(
			objectId,
			{
				$set: {
					archivedAt: new Date(),
				},
			},
			{ new: true },
		).exec();

		const student = await StudentModel.findById(existingProcess.studentId).lean<StudentDocument | null>();
		if (student) {
			await logStudentActivity({
				studentId: student._id.toString(),
				type: "PROCESS_UPDATED",
				performedBy,
				description: "Process completed",
				oldValue: {
					processId: student.processId?.toString() ?? null,
					processLabel: student.processLabel ?? null,
				},
				newValue: {
					processId: null,
					processLabel: null,
				},
			});
		}

		return true;
	},

	deleteStudentProcess: async (processId: string, performedBy: string): Promise<boolean> => {
		const objectId = Types.ObjectId.isValid(processId)
			? new Types.ObjectId(processId)
			: null;
		if (!objectId) return false;

		const existingProcess = await StudentProcessModel.findById(objectId).lean<StudentProcessDocument | null>();
		if (!existingProcess) {
			return false;
		}

		const student = await StudentModel.findById(existingProcess.studentId).lean<StudentDocument | null>();
		if (student && student.status !== "DROPPED") {
			throw new AppError(400, "Only processes for dropped students can be deleted");
		}

		await StudentProcessModel.findByIdAndDelete(objectId).exec();

		if (student && student.processId?.toString() === existingProcess._id.toString()) {
			await StudentModel.findByIdAndUpdate(
				student._id,
				{ $unset: { processId: 1, processLabel: 1 } },
				{ returnDocument: "after" },
			).exec();
		}

		if (student) {
			await logStudentActivity({
				studentId: student._id.toString(),
				type: "PROCESS_UPDATED",
				performedBy,
				description: "Process deleted (dropped student)",
				oldValue: {
					processId: existingProcess._id.toString(),
					processLabel: existingProcess.label,
				},
				newValue: {
					processId: null,
					processLabel: null,
				},
			});
		}

		return true;
	},

	findByLeadId: async (leadId: string): Promise<Student | null> => {
		const student = await StudentModel.findOne({
			leadId,
		}).lean<StudentDocument | null>();
		return student ? toStudent(student) : null;
	},

	getStudentActivities: async (
		studentId: string,
	): Promise<StudentActivityDocument[]> => {
		return StudentActivityModel.find({ studentId })
			.populate("performedBy", "name")
			.sort({ createdAt: -1 })
			.exec();
	},

	updateAssessment: async (
		studentId: string,
		assessmentType: AssessmentType,
		isDone: boolean,
		performedBy: string,
		note?: string,
	): Promise<Student | null> => {
		const student = await StudentModel.findById(
			studentId,
		).lean<StudentDocument | null>();
		if (!student) {
			throw new AppError(404, "Student not found");
		}

		const fieldName = assessmentFieldByType[assessmentType];
		const oldValue = {
			oralAssessmentDone: student.oralAssessmentDone ?? false,
			writtenAssessmentDone: student.writtenAssessmentDone ?? false,
			levelAssessmentDone: student.levelAssessmentDone ?? false,
		};
		const updatedStudent = await StudentModel.findByIdAndUpdate(
			student._id,
			{
				$set: {
					[fieldName]: isDone,
				},
			},
			{ returnDocument: "after" },
		).lean<StudentDocument | null>();

		if (!updatedStudent) {
			return null;
		}

		await logStudentActivity({
			studentId: student._id.toString(),
			type: "ASSESSMENT_UPDATED",
			performedBy,
			description: `${assessmentType} assessment marked ${isDone ? "done" : "undone"}`,
			note,
			oldValue,
			newValue: {
				[fieldName]: isDone,
			},
		});

		return toStudent(updatedStudent);
	},


	recordFollowUp: async (
		studentId: string,
		performedBy: string,
		note: string,
		nextFollowUpAtOverride?: Date,
	): Promise<Student | null> => {
		const student = await StudentModel.findById(
			studentId,
		).lean<StudentDocument | null>();
		if (!student) {
			throw new AppError(404, "Student not found");
		}

		const nextFollowUpAt = getDefaultStudentFollowUpAt(
			nextFollowUpAtOverride,
		);
		if (nextFollowUpAtOverride && nextFollowUpAt.getTime() < Date.now()) {
			throw new AppError(400, "Next follow-up date cannot be in the past");
		}
		const updatedStudent = await StudentModel.findByIdAndUpdate(
			student._id,
			{
				$set: {
					nextFollowUpAt,
				},
				$unset: {
					customNextFollowUpAt: 1,
				},
			},
			{ returnDocument: "after" },
		).lean<StudentDocument | null>();

		if (!updatedStudent) {
			return null;
		}

		await logStudentActivity({
			studentId: student._id.toString(),
			type: "FOLLOW_UP_RECORDED",
			performedBy,
			description: note,
			note,
			oldValue: {
				nextFollowUpAt: student.nextFollowUpAt?.toISOString() ?? null,
				customNextFollowUpAt:
					student.customNextFollowUpAt?.toISOString() ?? null,
			},
			newValue: {
				nextFollowUpAt: nextFollowUpAt.toISOString(),
				customNextFollowUpAt: null,
			},
		});

		return toStudent(updatedStudent);
	},

	startAdmission: async (
		leadId: string,
		mentorId?: string,
		batchId?: string,
		performedBy?: string,
		note?: string,
		manualZid?: string,
		counsellorId?: string,
	): Promise<Student | null> => {
		const existingLead = await LeadModel.findById(
			leadId,
		).lean<LeadDocument | null>();
		if (!existingLead) {
			return null;
		}

		const existingStudent = await StudentModel.findOne({
			leadId,
		}).lean<StudentDocument | null>();
		if (existingStudent) {
			const syncedStudent = await syncStudentProcess(
				existingStudent._id.toString(),
			);
			await logStudentActivity({
				studentId: existingStudent._id.toString(),
				type: "UPDATED",
				performedBy: performedBy ?? existingLead.createdBy.toString(),
				description:
					"Student already exists and was revisited during admission",
			});
			return toStudent((syncedStudent ?? existingStudent) as StudentDocument);
		}

		const latestDemo = getLatestLeadDemo(existingLead);
		const resolvedMentorId = mentorId ?? latestDemo?.mentorId?.toString();

		if (!existingLead.email) {
			throw new Error("Lead email is required before admission");
		}

		if (!performedBy) {
			throw new Error("admittedBy user is required");
		}

		const zidPrefix = resolveStudentZidPrefix(existingLead.courseType);
		const zid = await resolveStudentZid(zidPrefix, manualZid);
		const admittedAt = new Date();
		const nextFollowUpAt = getDefaultStudentFollowUpAt(
			existingLead.nextFollowUpAt,
		);
		const createdStudent = await createStudentWithZid(zidPrefix, {
			zid,
			leadId: existingLead._id,
			name: existingLead.name,
			phone: existingLead.phone,
			email: existingLead.email,
			courseType: existingLead.courseType,
			level: existingLead.level,
			admittedBy: performedBy,
			dateOfBirth: existingLead.dateOfBirth,
			residingCountry: existingLead.residingCountry,
			gender: existingLead.gender,
			primaryWhatsappNumber: existingLead.primaryWhatsappNumber,
			alternateWhatsappNumber: existingLead.alternateWhatsappNumber,
			studentInfo: existingLead.studentInfo,
			preferredLanguage: existingLead.preferredLanguage,
			preferredSchedule: existingLead.preferredSchedule,
			preferredDays: existingLead.preferredDays ?? [],
			timeslot: existingLead.preferredPlan
				? {
						classesPerWeek: existingLead.preferredPlan.timesPerWeek,
						durationMinutes: existingLead.preferredPlan.durationMinutes,
					}
				: undefined,
			price: existingLead.price,
			admissionFee: existingLead.admissionFee,
			mentorId: resolvedMentorId,
			counsellorId: await resolveStudentCounsellorId(
				counsellorId,
				resolvedMentorId,
				batchId,
			),

			nextFollowUpAt,
			admittedAt,
		});

		await LeadModel.findByIdAndUpdate(leadId, {
			$set: {
				admissionRequestedAt: admittedAt,
				studentId: createdStudent._id.toString(),
			},
		});

		const syncedStudent = await syncStudentProcess(
			createdStudent._id.toString(),
			getAdmissionProcessTemplate(existingLead.courseType, createdStudent._id.toString()),
		);

		await logStudentActivity({
			studentId: createdStudent._id.toString(),
			type: "CREATED",
			performedBy,
			description: `Admission started with ZID: ${zid}`,
			newValue: {
				status: "STUDENT",
				nextFollowUpAt: nextFollowUpAt.toISOString(),
			},
			note,
		});

		if (performedBy) {
			await ActivityService.logActivity(
				leadId,
				"STUDENT_CREATED",
				performedBy,
				`Admission started with ZID: ${zid}`,
				undefined,
				{
					zid,
					studentId: createdStudent._id.toString(),
					status: "STUDENT",
				},
				note,
			);
		}

		return toStudent(
			(syncedStudent ?? createdStudent.toObject()) as StudentDocument,
		);
	},

	confirmAdmission: async (
		leadId: string,
		mentorId?: string,
		batchId?: string,
		performedBy?: string,
		note?: string,
		manualZid?: string,
		counsellorId?: string,
	): Promise<Student | null> => {
		const existingLead = await LeadModel.findById(
			leadId,
		).lean<LeadDocument | null>();
		if (!existingLead) {
			return null;
		}

		const existingStudent = await StudentModel.findOne({
			leadId,
		}).lean<StudentDocument | null>();
		if (existingStudent) {
			const updatedExisting = await StudentModel.findByIdAndUpdate(
				existingStudent._id,
				{
					$set: {
						status: "STUDENT",
						mentorId: mentorId ?? existingStudent.mentorId,
						batchId: batchId ?? existingStudent.batchId,
						counsellorId:
							counsellorId || !existingStudent.counsellorId
								? await resolveStudentCounsellorId(
										counsellorId,
										mentorId ?? existingStudent.mentorId,
										batchId ?? existingStudent.batchId,
									)
								: existingStudent.counsellorId,
					},
				},
				{ returnDocument: "after" },
			).lean<StudentDocument | null>();

			if (!updatedExisting) {
				return null;
			}

			const syncedStudent = await syncStudentProcess(
				updatedExisting._id.toString(),
			);
			await logStudentActivity({
				studentId: updatedExisting._id.toString(),
				type: "STATUS_CHANGED",
				performedBy: performedBy ?? existingLead.createdBy.toString(),
				description: "Student confirmed from admission workflow",
				oldValue: { status: existingStudent.status },
				newValue: { status: "STUDENT" },
				note,
			});

			// Mark the lead as converted instead of deleting it — keeps the lead
			// record and its activity history intact for the Converted Leads view.
			// Clear its follow-up since a converted lead no longer needs one.
			await LeadModel.findByIdAndUpdate(leadId, {
				$set: {
					status: "CONVERTED",
					studentId: updatedExisting._id.toString(),
				},
				$unset: { nextFollowUpAt: 1 },
			});

			return toStudent((syncedStudent ?? updatedExisting) as StudentDocument);
		}

		const latestDemo = getLatestLeadDemo(existingLead);
		const resolvedMentorId = mentorId ?? latestDemo?.mentorId?.toString();

		if (!existingLead.email) {
			throw new Error("Lead email is required before admission");
		}

		if (!performedBy) {
			throw new Error("admittedBy user is required");
		}

		const zidPrefix = resolveStudentZidPrefix(existingLead.courseType);
		const zid = await resolveStudentZid(zidPrefix, manualZid);
		const admittedAt = new Date();
		const createdStudent = await createStudentWithZid(zidPrefix, {
			zid,
			leadId: existingLead._id,
			name: existingLead.name,
			phone: existingLead.phone,
			email: existingLead.email,
			courseType: existingLead.courseType,
			level: existingLead.level,
			admittedBy: performedBy,
			dateOfBirth: existingLead.dateOfBirth,
			residingCountry: existingLead.residingCountry,
			gender: existingLead.gender,
			primaryWhatsappNumber: existingLead.primaryWhatsappNumber,
			alternateWhatsappNumber: existingLead.alternateWhatsappNumber,
			studentInfo: existingLead.studentInfo,
			preferredLanguage: existingLead.preferredLanguage,
			preferredSchedule: existingLead.preferredSchedule,
			preferredDays: existingLead.preferredDays ?? [],
			timeslot: existingLead.preferredPlan
				? {
						classesPerWeek: existingLead.preferredPlan.timesPerWeek,
						durationMinutes: existingLead.preferredPlan.durationMinutes,
					}
				: undefined,
			price: existingLead.price,
			admissionFee: existingLead.admissionFee,
			mentorId: resolvedMentorId,
			counsellorId: await resolveStudentCounsellorId(
				counsellorId,
				resolvedMentorId,
				batchId,
			),

			nextFollowUpAt: getDefaultStudentFollowUpAt(existingLead.nextFollowUpAt),
			admittedAt,
		});

		// Move admission info to top-level lead fields and mark the lead as
		// converted instead of deleting it — keeps the lead record and its
		// activity history intact for the Converted Leads view. Clear its
		// follow-up since a converted lead no longer needs one.
		await LeadModel.findByIdAndUpdate(leadId, {
			$set: {
				formSent: true,
				formCompleted: true,
				admissionRequestedAt: admittedAt,
				studentId: createdStudent._id.toString(),
				status: "CONVERTED",
			},
			$unset: { nextFollowUpAt: 1 },
		});

		const syncedStudent = await syncStudentProcess(
			createdStudent._id.toString(),
			getAdmissionProcessTemplate(existingLead.courseType, createdStudent._id.toString()),
		);

		await logStudentActivity({
			studentId: createdStudent._id.toString(),
			type: "CREATED",
			performedBy,
			description: `Student created with ZID: ${zid}`,
			newValue: { status: "STUDENT" },
			note,
		});

		if (performedBy) {
			await ActivityService.logActivity(
				leadId,
				"ADMISSION_CONFIRMED",
				performedBy,
				`Confirmed admission for ${existingLead.phone}`,
				undefined,
				{
					studentId: createdStudent._id.toString(),
					mentorId: resolvedMentorId,
					batchId,
				},
				note,
			);

			await ActivityService.logActivity(
				leadId,
				"STUDENT_CREATED",
				performedBy,
				`Student created with ZID: ${zid}`,
				undefined,
				{
					zid,
					studentId: createdStudent._id.toString(),
				},
				note,
			);
		}

		return toStudent(
			(syncedStudent ?? createdStudent.toObject()) as StudentDocument,
		);
	},

	update: async (
		studentId: string,
		payload: Partial<{
			zid?: string;
			mentorId?: string;
			counsellorId?: string;
			batchId?: string | null;
			profilePic?: string | null;
			name?: string;
			phone?: string;
			email?: string;
			courseType?: Student["courseType"];
			level?: string;
			dateOfBirth?: Date | null;
			residingCountry?: string;
			gender?: Student["gender"];
			primaryWhatsappNumber?: string;
			alternateWhatsappNumber?: string;
			studentInfo?: string;
			preferredLanguage?: Student["preferredLanguage"];
			preferredSchedule?: string;
			preferredDays?: string[];
			timeslot?: Student["timeslot"] | null;
			price?: number | null;
			hearAboutUs?: string;
			status?: Student["status"];
			inactiveFrom?: Date | null;
			inactiveUntil?: Date | null;
			dropReason?: string;
			dropTemporary?: boolean;
			classStartConfirmedAt?: Date | null;
			classStarted?: boolean;
		}>,
		performedBy?: string,
	): Promise<Student | null> => {
		const student = await StudentModel.findById(studentId).lean<StudentDocument | null>();
		if (!student) {
			throw new AppError(404, "Student not found");
		}

		const $set: Record<string, unknown> = {
			mentorId: payload.mentorId ?? student.mentorId,
		};
		const $unset: Record<string, 1> = {};

		// The counsellor is the student's own; changing the mentor doesn't move it.
		if (payload.counsellorId !== undefined) {
			$set.counsellorId = await resolveStudentCounsellorId(payload.counsellorId);
		}

		if (payload.zid !== undefined) {
			const trimmed = payload.zid.trim().toUpperCase();
			const conflict = await StudentModel.findOne({ zid: trimmed, _id: { $ne: student._id } }).lean();
			if (conflict) {
				throw new AppError(409, `ZID ${trimmed} is already in use`);
			}
			$set.zid = trimmed;
		}

		if (payload.name !== undefined) {
			$set.name = payload.name;
		}

		if (payload.phone !== undefined) {
			$set.phone = payload.phone;
		}

		if (payload.email !== undefined) {
			$set.email = payload.email;
		}

		if (payload.courseType !== undefined) {
			$set.courseType = payload.courseType;
		}

		if (payload.level !== undefined) {
			$set.level = payload.level;
		}

		if (payload.dateOfBirth !== undefined) {
			if (payload.dateOfBirth === null) {
				$unset.dateOfBirth = 1;
			} else {
				$set.dateOfBirth = payload.dateOfBirth;
			}
		}

		if (payload.residingCountry !== undefined) {
			$set.residingCountry = payload.residingCountry;
		}

		if (payload.gender !== undefined) {
			$set.gender = payload.gender;
		}

		if (payload.primaryWhatsappNumber !== undefined) {
			$set.primaryWhatsappNumber = payload.primaryWhatsappNumber;
		}

		if (payload.alternateWhatsappNumber !== undefined) {
			$set.alternateWhatsappNumber = payload.alternateWhatsappNumber;
		}

		if (payload.studentInfo !== undefined) {
			$set.studentInfo = payload.studentInfo;
		}

		if (payload.preferredLanguage !== undefined) {
			$set.preferredLanguage = payload.preferredLanguage;
		}

		if (payload.preferredSchedule !== undefined) {
			$set.preferredSchedule = payload.preferredSchedule;
		}

		if (payload.preferredDays !== undefined) {
			$set.preferredDays = payload.preferredDays;
		}

		if (payload.timeslot !== undefined) {
			if (payload.timeslot === null) {
				$unset.timeslot = 1;
			} else {
				$set.timeslot = payload.timeslot;
			}
		}

		if (payload.price !== undefined) {
			if (payload.price === null) {
				$unset.price = 1;
			} else {
				$set.price = payload.price;
			}
		}

		if (payload.hearAboutUs !== undefined) {
			$set.hearAboutUs = payload.hearAboutUs;
		}

		const effectiveStatus = payload.status ?? student.status;

		if (payload.status !== undefined) {
			$set.status = payload.status;
			if (payload.status === "STUDENT") {
				$unset.inactiveFrom = 1;
				$unset.inactiveUntil = 1;
				$unset.dropReason = 1;
				$unset.dropTemporary = 1;
			} else if (payload.status === "BREAK") {
				$unset.dropReason = 1;
				$unset.dropTemporary = 1;
			} else if (payload.status === "DROPPED") {
				$unset.inactiveFrom = 1;
				$unset.inactiveUntil = 1;
				$unset.nextFollowUpAt = 1;
				$unset.customNextFollowUpAt = 1;
			}
		}

		if (effectiveStatus === "BREAK") {
			if (payload.inactiveFrom !== undefined) {
				if (payload.inactiveFrom === null) {
					$unset.inactiveFrom = 1;
				} else {
					$set.inactiveFrom = payload.inactiveFrom;
				}
			}

			if (payload.inactiveUntil !== undefined) {
				if (payload.inactiveUntil === null) {
					$unset.inactiveUntil = 1;
				} else {
					$set.inactiveUntil = payload.inactiveUntil;
				}
			}

			if (payload.inactiveUntil !== undefined && payload.inactiveUntil !== null) {
				$set.nextFollowUpAt = payload.inactiveUntil;
				$unset.customNextFollowUpAt = 1;
			}
		} else if (effectiveStatus === "DROPPED" && payload.dropReason !== undefined) {
			if (payload.dropReason.trim()) {
				$set.dropReason = payload.dropReason.trim();
			} else {
				$unset.dropReason = 1;
			}
			$unset.nextFollowUpAt = 1;
			$unset.customNextFollowUpAt = 1;
		}

		if (effectiveStatus === "DROPPED" && payload.dropTemporary !== undefined) {
			if (payload.dropTemporary) {
				$set.dropTemporary = true;
			} else {
				$unset.dropTemporary = 1;
			}
		}

		if (payload.batchId === null) {
			$unset.batchId = 1;
		} else if (payload.batchId !== undefined) {
			$set.batchId = payload.batchId;
		}

		if (payload.profilePic !== undefined) {
			if (payload.profilePic === null) {
				$unset.profilePic = 1;
			} else {
				$set.profilePic = payload.profilePic;
			}
		}

		if (payload.classStartConfirmedAt !== undefined) {
			if (payload.classStartConfirmedAt === null) {
				$unset.classStartConfirmedAt = 1;
			} else {
				$set.classStartConfirmedAt = payload.classStartConfirmedAt;
				$set.classStarted = false;
			}
		}

		if (payload.classStarted !== undefined) {
			$set.classStarted = payload.classStarted;
		}

		const updatedStudent = await StudentModel.findByIdAndUpdate(
			student._id,
			{
				$set,
				...(Object.keys($unset).length > 0 ? { $unset } : {}),
			},
			{ returnDocument: "after" },
		).lean<StudentDocument | null>();

		// If profile picture changed/removed, delete the old S3 object if it was hosted on our bucket
		if (payload.profilePic !== undefined) {
			const oldPic = student.profilePic;
			const newPic = updatedStudent?.profilePic ?? null;
			if (oldPic && oldPic !== newPic) {
				await deleteObjectFromUrl(oldPic).catch(() => undefined);
			}
		}

		if (!updatedStudent) return null;

		const actorId = performedBy ?? student.admittedBy.toString();
		const breakReminderId = student.breakReminderId?.toString();
		const breakEndDate = updatedStudent.inactiveUntil ?? payload.inactiveUntil ?? student.inactiveUntil;

		if (updatedStudent.status === "BREAK" && breakEndDate) {
			const reminderNote = `Break ends for ${updatedStudent.name ?? updatedStudent.zid}`;
			if (breakReminderId) {
				const reminder = await ReminderService.updateReminder(breakReminderId, {
					date: breakEndDate,
					note: reminderNote,
					isDone: false,
				}).catch(() => null);

				if (!reminder) {
					const createdReminder = await ReminderService.createReminder(
						updatedStudent._id.toString(),
						"student",
						actorId,
						{ date: breakEndDate, note: reminderNote },
						"student-break",
					);
					await StudentModel.findByIdAndUpdate(updatedStudent._id, {
						$set: { breakReminderId: createdReminder.id },
					});
				}
			} else {
				const createdReminder = await ReminderService.createReminder(
					updatedStudent._id.toString(),
					"student",
					actorId,
					{ date: breakEndDate, note: reminderNote },
					"student-break",
				);
				await StudentModel.findByIdAndUpdate(updatedStudent._id, {
					$set: { breakReminderId: createdReminder.id },
				});
			}
		} else if ((updatedStudent.status === "STUDENT" || updatedStudent.status === "DROPPED") && breakReminderId) {
			await ReminderService.updateReminder(breakReminderId, {
				isDone: true,
			}).catch(() => undefined);
			await StudentModel.findByIdAndUpdate(updatedStudent._id, {
				$unset: { breakReminderId: 1 },
			});
		}

		await logStudentActivity({
			studentId: student._id.toString(),
			type:
				payload.status !== undefined
					? "STATUS_CHANGED"
					: payload.batchId !== undefined || payload.mentorId !== undefined
						? "PROCESS_UPDATED"
						: "UPDATED",
			performedBy: performedBy ?? student.admittedBy.toString(),
			description:
				payload.status === "BREAK"
					? "Student put on break"
					: payload.status === "DROPPED"
						? "Student dropped"
						: payload.status === "STUDENT"
							? "Student marked active"
							: payload.batchId !== undefined || payload.mentorId !== undefined
								? "Admission process updated"
								: hasProfileFieldChange(payload as unknown as Record<string, unknown>)
									? "Profile updated"
									: "Student updated",
			oldValue: {
				status: student.status,
				name: student.name ?? null,
				phone: student.phone,
				email: student.email,
				mentorId: student.mentorId?.toString(),
				batchId: student.batchId?.toString(),
				profilePic: student.profilePic ?? null,
			},
			newValue: {
				status: updatedStudent.status,
				name: updatedStudent.name ?? null,
				phone: updatedStudent.phone,
				email: updatedStudent.email,
				mentorId: updatedStudent.mentorId?.toString(),
				batchId: updatedStudent.batchId?.toString(),
				profilePic: updatedStudent.profilePic ?? null,
			},
		});

		// Only touch the admission process on a genuine status change, or to keep
		// an already-existing process in sync. Plain field edits (e.g. assigning
		// an already-admitted student to a batch/mentor) must not spawn a brand
		// new onboarding process for students that never had one.
		const hasExistingProcess = await StudentProcessModel.exists({
			studentId: updatedStudent._id,
		});
		if (payload.status !== undefined || hasExistingProcess) {
			const synced = await syncStudentProcess(updatedStudent._id.toString());
			return toStudent((synced ?? updatedStudent) as StudentDocument);
		}

		return toStudent(updatedStudent as StudentDocument);
	},
};
