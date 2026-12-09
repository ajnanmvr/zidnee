import { Types } from "mongoose";
import { expect, it } from "vitest";
import { LeadActivityModel } from "@/modules/leads/activity.model.js";
import { LeadModel } from "@/modules/leads/lead.model.js";
import { LeadService } from "@/modules/leads/lead.service.js";

it("identifies closed leads that completed at least one demo", async () => {
	const owner = new Types.ObjectId();
	const now = new Date();
	const [afterDemo, beforeDemo, active] = await LeadModel.create([
		{ phone: "9000000041", createdBy: owner, assignedTo: owner, status: "CLOSED", demos: [{ requestedAt: now, completedAt: now }, { requestedAt: now }] },
		{ phone: "9000000042", createdBy: owner, assignedTo: owner, status: "CLOSED", demos: [{ requestedAt: now }] },
		{ phone: "9000000043", createdBy: owner, assignedTo: owner, status: "DEMO_COMPLETED", demos: [{ requestedAt: now, completedAt: now }] },
	]);
	const { leads } = await LeadService.listReportLeads({ userId: owner.toString(), scope: "mine" });
	expect(leads.filter((lead) => lead.status === "CLOSED").map((lead) => lead.id).sort()).toEqual([afterDemo.id, beforeDemo.id].sort());
	expect(leads.filter((lead) => lead.droppedAfterDemo).map((lead) => lead.id)).toEqual([afterDemo.id]);
	expect(leads.find((lead) => lead.id === active.id)?.droppedAfterDemo).toBe(false);
});

it("reports personal lead counts using both the creator and the assignment actor", async () => {
	const me = new Types.ObjectId().toString();
	const other = new Types.ObjectId().toString();
	const [created, initiallyAssigned, selfAssigned, reassignedByOther] = await LeadModel.create([
		{ phone: "9000000011", createdBy: me, assignedTo: other },
		{ phone: "9000000012", createdBy: other, assignedTo: me },
		{ phone: "9000000013", createdBy: other, assignedTo: other },
		{ phone: "9000000014", createdBy: me, assignedTo: other },
	]);
	await LeadService.update(selfAssigned.id, { assignedTo: me }, me);
	await LeadService.update(reassignedByOther.id, { assignedTo: me, name: "Returned lead" }, other);

	const mine = await LeadService.listReportLeads({ userId: me, scope: "mine" });
	const filtered = await LeadService.listReportLeads({ userId: me, scope: "all", assignedToFilter: other });
	const ids = (rows: { id: string }[]) => rows.map((row) => row.id).sort();

	expect(ids(mine.leads)).toEqual([initiallyAssigned.id, selfAssigned.id, reassignedByOther.id].sort());
	expect(ids(filtered.leads)).toEqual([created.id]);
	expect(ids(mine.personal.createdByMe)).toEqual([created.id, reassignedByOther.id].sort());
	expect(ids(mine.personal.assignedByOthers)).toEqual([initiallyAssigned.id, reassignedByOther.id].sort());
	expect(filtered.personal).toEqual(mine.personal);
});

it("filters deleted leads by latest deletion actor and date before paginating", async () => {
	const owner = new Types.ObjectId();
	const other = new Types.ObjectId();
	const [alpha, beta] = await LeadModel.create([
		{ name: "Alpha", phone: "9000000021", createdBy: owner, assignedTo: owner, status: "CLOSED" },
		{ name: "Beta", phone: "9000000022", createdBy: owner, assignedTo: owner, status: "CLOSED" },
	]);
	await LeadActivityModel.create([
		{ leadId: alpha.id, performedBy: owner, type: "DELETED", description: "First deletion", createdAt: "2026-01-01" },
		{ leadId: alpha.id, performedBy: other, type: "DELETED", description: "Latest deletion", note: "Duplicate", createdAt: "2026-01-03" },
		{ leadId: beta.id, performedBy: owner, type: "DELETED", description: "Deleted", createdAt: "2026-01-02" },
	]);

	const base = { createdBy: owner.toString(), scope: "mine", timeFilter: "all", status: "CLOSED", limit: 1 } as const;
	const byActor = await LeadService.listLeads({ ...base, deletedBy: owner.toString() });
	expect(byActor.total).toBe(1);
	expect(byActor.leads[0]?.id).toBe(beta.id);
	expect(byActor.deletionActors?.map(({ id }) => id)).toEqual(expect.arrayContaining([owner.toString(), other.toString()]));

	const byDate = await LeadService.listLeads({ ...base, deletedFrom: "2026-01-03", search: "alpha" });
	expect(byDate.total).toBe(1);
	expect(byDate.leads[0]).toMatchObject({ id: alpha.id, closeReason: "Duplicate" });
});

it("returns a deleted lead to Follow Up once and enforces assignment scope", async () => {
	const assignee = new Types.ObjectId();
	const other = new Types.ObjectId().toString();
	const lead = await LeadModel.create({
		phone: "9000000031",
		createdBy: assignee,
		assignedTo: assignee,
		status: "CLOSED",
		customNextFollowUpAt: new Date("2030-01-01"),
	});

	await expect(LeadService.recover(lead.id, other, false)).resolves.toBe(false);
	await expect(LeadService.recover(lead.id, assignee.toString(), false)).resolves.toBe(true);
	await expect(LeadService.recover(lead.id, other, true)).resolves.toBe(false);
	const recovered = await LeadModel.findById(lead.id).lean();
	expect(recovered).toMatchObject({ status: "FOLLOW_UP", assignedTo: assignee, nextFollowUpAt: expect.any(Date) });
	expect(recovered?.customNextFollowUpAt).toBeUndefined();
	expect(await LeadActivityModel.countDocuments({ leadId: lead.id, type: "STATUS_CHANGED" })).toBe(1);
});
