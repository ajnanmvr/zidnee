import type { Reminder } from "@repo/schema";
import mongoose, { type Model, Schema, type Types } from "mongoose";

export type ReminderDocument = Omit<
	Reminder,
	"id" | "linkedPerson" | "createdBy" | "assignedTo"
> & {
	_id: Types.ObjectId;
	linkedPersonId: Types.ObjectId;
	linkedPersonType: string;
	source?: "manual" | "student-break";
	createdBy: Types.ObjectId;
	assignedTo: Types.ObjectId;
	date: Date;
	isDone: boolean;
	createdAt: Date;
	updatedAt: Date;
};

const reminderSchema = new Schema<ReminderDocument>(
	{
		linkedPersonId: {
				type: Schema.Types.ObjectId,
				required: true,
				index: true,
			},
		linkedPersonType: {
				type: String,
				required: true,
				index: true,
			},
		date: {
			type: Date,
			required: true,
			index: true,
		},
		note: {
			type: String,
			required: true,
			trim: true,
			maxlength: 500,
		},
		source: {
			type: String,
			enum: ["manual", "student-break"],
		},
		isDone: {
			type: Boolean,
			default: false,
			index: true,
		},
		createdBy: {
			type: Schema.Types.ObjectId,
			ref: "User",
			required: true,
			index: true,
		},
		assignedTo: {
			type: Schema.Types.ObjectId,
			ref: "User",
			required: true,
			index: true,
		},
	},
	{
		timestamps: true,
	},
);

export const ReminderModel: Model<ReminderDocument> = mongoose.model(
	"Reminder",
	reminderSchema,
	"reminders",
);
