import { Link, useSearchParams } from "react-router-dom";
import toast from "react-hot-toast";
import { hasCompletedLeadDemo } from "@/features/dashboard/lead-demo-utils";
import { useSession } from "@/lib/session";
import { useDueLeadFollowUpsQuery } from "@/features/leads/leads.queries";
import { useRecoverLeadMutation } from "@/features/leads/use-lead-mutations";
import { useHasPermission } from "@/lib/hooks/use-has-permission";

const fmt = (value?: string | null) =>
	value ? new Date(value).toLocaleDateString("en-US", { day: "numeric", month: "short", year: "numeric" }) : "?";

const dateBoundary = (value: string, endOfDay = false) => {
	if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return undefined;
	const date = new Date(`${value}T${endOfDay ? "23:59:59.999" : "00:00:00.000"}`);
	return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
};

const filterClass = "rounded-lg border border-gray-200 bg-white px-2.5 py-1.5 text-sm text-gray-700";

export const ClosedLeadsPage = () => {
	const { token } = useSession();
	const canReadAll = useHasPermission("LEAD_READ_ALL");
	const canRecover = useHasPermission("LEAD_DELETE");
	const recoverLead = useRecoverLeadMutation();
	const [params, setParams] = useSearchParams();
	const scope = canReadAll && params.get("scope") !== "mine" ? "all" : "mine";
	const search = params.get("search") ?? "";
	const deletedBy = params.get("deletedBy") ?? "";
	const from = params.get("from") ?? "";
	const to = params.get("to") ?? "";
	const sort = params.get("sort") ?? "deletedAt";
	const page = Math.max(1, Number.parseInt(params.get("page") ?? "1", 10) || 1);

	const update = (changes: Record<string, string>) => {
		const next = new URLSearchParams(params);
		next.delete("page");
		for (const [key, value] of Object.entries(changes)) {
			if (value) next.set(key, value);
			else next.delete(key);
		}
		setParams(next, { replace: true });
	};

	const leadsQuery = useDueLeadFollowUpsQuery(token, {
		scope,
		status: "CLOSED",
		page,
		search,
		sortBy: sort,
		deletion: { deletedBy, deletedFrom: dateBoundary(from), deletedTo: dateBoundary(to, true) },
	});
	const rows = leadsQuery.data?.leads ?? [];
	const actors = leadsQuery.data?.deletionActors ?? [];
	const pagination = leadsQuery.data?.pagination;
	const rowOffset = pagination ? (pagination.page - 1) * pagination.pageSize : 0;
	const recover = async (leadId: string) => {
		try {
			await recoverLead.mutateAsync(leadId);
			toast.success("Lead recovered to Follow Up");
			if (page > 1 && rows.length === 1) update({ page: String(page - 1) });
		} catch (error) {
			toast.error(error instanceof Error ? error.message : "Unable to recover lead");
		}
	};

	return (
		<div className="space-y-4">
			<div className="flex flex-wrap items-center gap-2 rounded-xl border border-gray-200 bg-white px-4 py-3">
				{canReadAll && (["mine", "all"] as const).map((option) => (
					<button key={option} type="button" aria-pressed={scope === option} onClick={() => update({ scope: option, deletedBy: "" })} className={`${filterClass} capitalize aria-pressed:border-rose-600 aria-pressed:bg-rose-600 aria-pressed:text-white`}>{option}</button>
				))}
				<input type="search" aria-label="Search deleted leads" value={search} onChange={(e) => update({ search: e.target.value })} placeholder="Search by name or phone?" className={`${filterClass} w-60 max-w-full`} />
				{search && <button type="button" className={filterClass} onClick={() => update({ search: "" })}>Clear search</button>}
				<select aria-label="Deleted by" value={deletedBy} onChange={(e) => update({ deletedBy: e.target.value })} className={filterClass}>
					<option value="">All users who deleted leads</option>
					{deletedBy && !actors.some((actor) => actor.id === deletedBy) && <option value={deletedBy}>Selected user</option>}
					{actors.map((actor) => <option key={actor.id} value={actor.id}>{actor.name}</option>)}
				</select>
				<label className="flex items-center gap-2 text-xs text-gray-600">From<input type="date" aria-label="Deleted from" value={from} onChange={(e) => update({ from: e.target.value })} className={filterClass} /></label>
				<label className="flex items-center gap-2 text-xs text-gray-600">To<input type="date" aria-label="Deleted to" value={to} onChange={(e) => update({ to: e.target.value })} className={filterClass} /></label>
				{(from || to) && <button type="button" className={filterClass} onClick={() => update({ from: "", to: "" })}>Clear dates</button>}
				<label className="ml-auto flex items-center gap-2 text-xs text-gray-600">
					Sort by
					<select value={sort} onChange={(e) => update({ sort: e.target.value })} className={filterClass}>
						<option value="deletedAt">Deleted date</option>
						<option value="name">Name (A?Z)</option>
						<option value="deletedBy">Deleted by (A?Z)</option>
					</select>
				</label>
			</div>

			{/* Table */}
			<div className="rounded-xl border border-gray-200 bg-white overflow-hidden">
				{leadsQuery.isLoading ? (
					<p className="py-10 text-center text-sm text-gray-400">Loading…</p>
				) : leadsQuery.isError ? (
					<p role="alert" className="py-10 text-center text-sm text-red-600">Unable to load deleted leads.</p>
				) : rows.length === 0 ? (
					<p className="py-10 text-center text-sm text-gray-400">No deleted leads found.</p>
				) : (
					<>
						<table className="min-w-full text-sm">
							<thead className="border-b border-gray-100 bg-gray-50 text-left text-xs font-semibold uppercase tracking-wide text-gray-500">
								<tr>
									<th className="px-4 py-2.5">SL No.</th>
									<th className="px-4 py-2.5">Lead</th>
									<th className="px-4 py-2.5 hidden sm:table-cell">Reason</th>
									<th className="px-4 py-2.5 hidden md:table-cell">Deleted by</th>
									<th className="px-4 py-2.5 hidden md:table-cell">Date</th>
									<th className="px-4 py-2.5" />
								</tr>
							</thead>
							<tbody className="divide-y divide-gray-100">
								{rows.map((lead, index) => (
									<tr key={lead.id} className="hover:bg-gray-50/60">
										<td className="px-4 py-3 text-xs text-gray-400">{rowOffset + index + 1}</td>
										<td className="px-4 py-3">
											<Link to={`/leads/${lead.id}`} className="font-medium text-gray-800 hover:text-blue-700">{lead.name ?? "—"}</Link>
											<p className="text-xs text-gray-400">{lead.phone}</p>
											{hasCompletedLeadDemo(lead) && <span className="mt-1 inline-block rounded-full bg-amber-100 px-2 py-0.5 text-xs font-semibold text-amber-800">Dropped after demo</span>}
										</td>
										<td className="px-4 py-3 hidden sm:table-cell">
											<span className="text-xs text-gray-600">{lead.closeReason ?? "—"}</span>
										</td>
										<td className="px-4 py-3 hidden md:table-cell text-xs text-gray-500">{lead.deletedBy ?? "—"}</td>
										<td className="px-4 py-3 hidden md:table-cell text-xs text-gray-400">{fmt(lead.deletedAt)}</td>
										<td className="px-4 py-3 text-right">
											<div className="flex flex-wrap justify-end gap-2">
												<Link to={`/leads/${lead.id}`} className="rounded-lg border border-gray-200 px-2.5 py-1 text-xs font-semibold text-gray-600 hover:border-gray-300">View</Link>
												{canRecover && (
													<button type="button" disabled={recoverLead.isPending} onClick={() => void recover(lead.id)} className="rounded-lg border border-emerald-200 px-2.5 py-1 text-xs font-semibold text-emerald-700 hover:bg-emerald-50 disabled:opacity-50">
														{recoverLead.isPending && recoverLead.variables === lead.id ? "Recovering…" : "Recover"}
													</button>
												)}
											</div>
										</td>
									</tr>
								))}
							</tbody>
						</table>
						{pagination && (
							<div className="flex flex-wrap items-center justify-between gap-2 border-t border-gray-100 px-4 py-3 text-xs text-gray-600">
								<p>{pagination.total} deleted {pagination.total === 1 ? "lead" : "leads"}</p>
								{pagination.totalPages > 1 && (
									<div className="flex items-center gap-2">
										<button type="button" disabled={page === 1} onClick={() => update({ page: String(page - 1) })} className={`${filterClass} disabled:opacity-40`}>Previous</button>
										<span>Page {page} of {pagination.totalPages}</span>
										<button type="button" disabled={page >= pagination.totalPages} onClick={() => update({ page: String(page + 1) })} className={`${filterClass} disabled:opacity-40`}>Next</button>
									</div>
								)}
							</div>
						)}
					</>
				)}
			</div>
		</div>
	);
};

export default ClosedLeadsPage;
