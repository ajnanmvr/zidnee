import type { DemoReportRow } from "@repo/schema";
import { useState } from "react";
import { HiCalendarDays, HiCheckCircle, HiInboxStack } from "react-icons/hi2";
import { Link, useParams, useSearchParams } from "react-router-dom";
import {
	Bar,
	BarChart,
	CartesianGrid,
	ResponsiveContainer,
	Tooltip,
	XAxis,
	YAxis,
} from "recharts";
import { useDemoReportQuery } from "@/features/leads/leads.queries";
import { KpiCard, PALETTE } from "@/features/reports/report-ui";
import { useCounsellorsQuery } from "@/features/users/users.queries";
import {
	useHasAnyPermission,
	useHasPermission,
} from "@/lib/hooks/use-has-permission";
import { useSession } from "@/lib/session";

const periods = [
	{ id: "today", label: "Today" },
	{ id: "last3days", label: "Last 3 Days" },
	{ id: "last7days", label: "Last 7 Days" },
	{ id: "thisWeek", label: "This Week (Mon–Sun)" },
	{ id: "thisMonth", label: "This Month" },
	{ id: "lastMonth", label: "Last Month" },
	{ id: "custom", label: "Custom" },
] as const;

type Period = (typeof periods)[number]["id"];

const selectClass =
	"rounded-lg border border-gray-300 bg-white px-2.5 py-1.5 text-sm text-gray-900";

const reportPath = "/demo-management/report";
const panelClass =
	"space-y-2.5 rounded-2xl border border-gray-200 bg-white p-3 shadow-sm";

const metrics = [
	{
		id: "requests",
		dateField: "requestedAt",
		dateLabel: "Requested at",
		label: "Demo Requests",
		icon: HiInboxStack,
		color: "bg-amber-100 text-amber-700",
		chartColor: PALETTE.amber,
		tone: "amber",
		shortLabel: "Requested",
	},
	{
		id: "scheduled",
		dateField: "assignedAt",
		dateLabel: "Mentor assigned at",
		label: "Scheduled Demos",
		icon: HiCalendarDays,
		color: "bg-blue-100 text-blue-700",
		chartColor: PALETTE.blue,
		tone: "blue",
		shortLabel: "Assigned",
	},
	{
		id: "completed",
		dateField: "completedAt",
		dateLabel: "Completed at",
		label: "Completed Demos",
		icon: HiCheckCircle,
		color: "bg-emerald-100 text-emerald-700",
		chartColor: PALETTE.emerald,
		tone: "emerald",
		shortLabel: "Completed",
	},
] as const;

const dateFormatter = new Intl.DateTimeFormat("en-GB", {
	timeZone: "Asia/Kolkata",
	year: "numeric",
	month: "2-digit",
	day: "2-digit",
});

function reportDate(value: Date) {
	const [day, month, year] = dateFormatter.format(value).split("/");
	return `${year}-${month}-${day}`;
}

function dateRange(
	period: Period,
	today: string,
	from: string,
	to: string,
): [string, string] {
	const date = new Date(today);
	const year = date.getUTCFullYear();
	const month = date.getUTCMonth();
	const day = date.getUTCDate();
	const calendarDate = (monthOffset: number, dayOfMonth: number) =>
		new Date(Date.UTC(year, month + monthOffset, dayOfMonth))
			.toISOString()
			.slice(0, 10);

	switch (period) {
		case "today":
			return [today, today];
		case "last3days":
			return [calendarDate(0, day - 2), today];
		case "last7days":
			return [calendarDate(0, day - 6), today];
		case "thisWeek": {
			const monday = day - ((date.getUTCDay() + 6) % 7);
			return [calendarDate(0, monday), calendarDate(0, monday + 6)];
		}
		case "thisMonth":
			return [calendarDate(0, 1), calendarDate(1, 0)];
		case "lastMonth":
			return [calendarDate(-1, 1), calendarDate(0, 0)];
		case "custom":
			return [from, to];
	}
}

type DemoGroups = [DemoReportRow[], DemoReportRow[], DemoReportRow[]];
type ReportSection = "current" | "activity";

function DemoCounts({
	rows,
	section,
	search,
}: {
	rows: DemoGroups;
	section: ReportSection;
	search: string;
}) {
	return (
		<div
			className={`grid grid-cols-2 gap-2 sm:grid-cols-3 ${section === "activity" ? "lg:grid-cols-1" : ""}`}
		>
			{metrics.map(({ id, label, icon: Icon, tone }, index) => (
				<KpiCard
					key={id}
					compact
					label={label}
					value={rows[index]?.length ?? 0}
					tone={tone}
					icon={<Icon aria-hidden="true" className="h-4 w-4" />}
					action={
						<Link
							to={{ pathname: [reportPath, section, id].join("/"), search }}
							aria-label={`View ${label.toLowerCase()} ${section === "current" ? "in current counts" : "in activity by date"}`}
							className="rounded-full px-2 py-1 text-xs font-semibold text-teal-700 transition-colors hover:bg-teal-50"
						>
							View
						</Link>
					}
				/>
			))}
		</div>
	);
}

const chartDayFormatter = new Intl.DateTimeFormat("en-IN", {
	day: "numeric",
	month: "short",
	timeZone: "UTC",
});
const chartMonthFormatter = new Intl.DateTimeFormat("en-IN", {
	month: "short",
	year: "numeric",
	timeZone: "UTC",
});

function DemoActivityChart({
	activity,
	start,
	end,
}: {
	activity: DemoGroups;
	start: string;
	end: string;
}) {
	const span = (Date.parse(end) - Date.parse(start)) / 86_400_000;
	const monthly = span > 45;
	const annual = span > 730;
	const keyFor = (day: string) =>
		annual ? day.slice(0, 4) : monthly ? day.slice(0, 7) : day;
	const buckets = new Map<
		string,
		{ date: string; requests: number; scheduled: number; completed: number }
	>();
	const first = Date.parse(start);
	const last = Date.parse(end);
	for (const date = new Date(first); date.getTime() <= last; ) {
		const key = keyFor(date.toISOString().slice(0, 10));
		buckets.set(key, { date: key, requests: 0, scheduled: 0, completed: 0 });
		if (annual) date.setUTCFullYear(date.getUTCFullYear() + 1, 0, 1);
		else if (monthly) date.setUTCMonth(date.getUTCMonth() + 1, 1);
		else date.setUTCDate(date.getUTCDate() + 1);
	}
	metrics.forEach(({ id, dateField }, index) => {
		for (const demo of activity[index] ?? []) {
			const timestamp = demo[dateField];
			if (!timestamp) continue;
			const bucket = buckets.get(keyFor(reportDate(new Date(timestamp))));
			if (bucket) bucket[id]++;
		}
	});
	const formatLabel = (date: string) => {
		if (annual) return date;
		return monthly
			? chartMonthFormatter.format(new Date(`${date}-01`))
			: chartDayFormatter.format(new Date(date));
	};
	return (
		<figure className="min-w-0 rounded-xl border border-slate-200 bg-slate-50/70 px-2 pt-2.5 pb-1 sm:px-3">
			<figcaption className="mb-1.5 flex flex-wrap items-center justify-between gap-2">
				<span className="text-sm font-semibold text-slate-800">
					{annual
						? "Activity by year"
						: monthly
							? "Activity by month"
							: "Activity by day"}
				</span>
				<ul className="flex flex-wrap gap-x-4 gap-y-1 text-xs font-medium text-slate-600">
					{metrics.map(({ id, shortLabel, chartColor }) => (
						<li key={id} className="flex items-center gap-1.5">
							<span
								className="h-2.5 w-2.5 rounded-sm"
								style={{ backgroundColor: chartColor }}
								aria-hidden="true"
							/>
							{shortLabel}
						</li>
					))}
				</ul>
			</figcaption>
			{activity.every((rows) => rows.length === 0) ? (
				<p className="grid min-h-24 place-items-center text-center text-sm text-slate-600">
					No demo activity for this date range.
				</p>
			) : (
				<div className="h-40 min-w-0 lg:h-48">
					<ResponsiveContainer width="100%" height="100%">
						<BarChart
							data={[...buckets.values()]}
							accessibilityLayer
							margin={{ top: 8, right: 8, bottom: 2, left: 0 }}
						>
							<CartesianGrid
								vertical={false}
								stroke="#e2e8f0"
								strokeDasharray="4 4"
							/>
							<XAxis
								dataKey="date"
								tickFormatter={formatLabel}
								minTickGap={26}
								axisLine={false}
								tickLine={false}
								tickMargin={8}
								tick={{ fontSize: 11, fill: "#475569" }}
							/>
							<YAxis
								allowDecimals={false}
								width={36}
								axisLine={false}
								tickLine={false}
								tick={{ fontSize: 11, fill: "#475569" }}
							/>
							<Tooltip
								labelFormatter={formatLabel}
								cursor={{ fill: "#e2e8f0", opacity: 0.55 }}
							/>
							{metrics.map(({ id, shortLabel, chartColor }) => (
								<Bar
									key={id}
									dataKey={id}
									name={shortLabel}
									fill={chartColor}
									maxBarSize={36}
									radius={[4, 4, 0, 0]}
									isAnimationActive={false}
								/>
							))}
						</BarChart>
					</ResponsiveContainer>
				</div>
			)}
		</figure>
	);
}

const detailDateFormatter = new Intl.DateTimeFormat("en-IN", {
	timeZone: "Asia/Kolkata",
	dateStyle: "medium",
	timeStyle: "short",
});

function formatDetailDate(value: string | null) {
	return value ? detailDateFormatter.format(new Date(value)) : "?";
}

function DemoDetails({
	rows,
	metric,
	section,
	dateLabel,
	search,
}: {
	rows: DemoReportRow[];
	metric: (typeof metrics)[number];
	section: ReportSection;
	dateLabel?: string;
	search: string;
}) {
	const [query, setQuery] = useState("");
	const canReadLead = useHasAnyPermission([
		"LEAD_PROFILE_READ",
		"LEAD_READ_MY",
		"LEAD_READ_ALL",
	]);
	const term = query.trim().toLowerCase().replace(/^#/, "");
	const visibleRows = rows
		.filter(
			(demo) =>
				!term ||
				demo.leadName?.toLowerCase().includes(term) ||
				String(demo.slNo ?? "").includes(term),
		)
		.sort((a, b) =>
			(b[metric.dateField] ?? "").localeCompare(a[metric.dateField] ?? ""),
		);
	const Icon = metric.icon;
	const columns = [
		"Lead",
		"Level",
		"Course type",
		"Sales",
		"Attempt",
		metric.dateLabel,
		...(metric.id === "requests"
			? ["Assigned to"]
			: ["Scheduled for", "Mentor", "Counsellor"]),
	];

	return (
		<div className="space-y-3">
			<header className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-gray-200 bg-white px-5 py-4 shadow-sm">
				<div className="flex items-center gap-3">
					<div
						className={`flex h-10 w-10 items-center justify-center rounded-xl ${metric.color}`}
					>
						<Icon aria-hidden="true" className="h-5 w-5" />
					</div>
					<div>
						<h1 className="text-lg font-bold text-gray-900">{metric.label}</h1>
						<p className="mt-0.5 text-sm text-gray-500">
							{section === "current"
								? "Current Demo Counts"
								: "Demo Activity by Date"}
							{dateLabel && ` ? ${dateLabel}`}
							{` ? ${rows.length} ${rows.length === 1 ? "demo" : "demos"}`}
						</p>
					</div>
				</div>
				<Link
					to={{ pathname: reportPath, search }}
					className="rounded-xl border border-gray-200 px-3 py-1.5 text-sm font-semibold text-gray-700 hover:bg-gray-50"
				>
					Back to Demo Report
				</Link>
			</header>

			<div className="flex items-center gap-2 rounded-xl border border-gray-200 bg-white px-4 py-3">
				<input
					type="search"
					aria-label="Search by lead name or number"
					placeholder="Search by lead name or number?"
					value={query}
					onChange={(event) => setQuery(event.target.value)}
					className="w-64 min-w-0 rounded-lg border border-gray-200 px-3 py-1.5 text-sm outline-none focus:border-violet-400 focus:ring-2 focus:ring-violet-100"
				/>
				{query && (
					<button
						type="button"
						onClick={() => setQuery("")}
						className="rounded-lg border border-gray-200 px-3 py-1.5 text-xs font-medium text-gray-500 hover:bg-gray-50"
					>
						Clear
					</button>
				)}
			</div>

			<div className="overflow-hidden rounded-2xl border border-gray-200 bg-white shadow-sm">
				{visibleRows.length === 0 ? (
					<div className="py-16 text-center">
						<Icon
							aria-hidden="true"
							className="mx-auto h-10 w-10 text-gray-200"
						/>
						<p className="mt-2 text-sm text-gray-500">
							{term
								? "No demos match your search."
								: "No demos match these filters."}
						</p>
					</div>
				) : (
					<div className="overflow-x-auto">
						<table
							aria-label={metric.label}
							className="min-w-full border-collapse text-sm"
						>
							<thead>
								<tr className="border-b border-gray-100 bg-gray-50/80">
									{columns.map((label) => (
										<th
											key={label}
											scope="col"
											className="whitespace-nowrap px-4 py-2.5 text-left text-[11px] font-bold uppercase tracking-widest text-gray-500"
										>
											{label}
										</th>
									))}
								</tr>
							</thead>
							<tbody>
								{visibleRows.map((demo) => {
									const name = demo.leadName || "Unnamed lead";
									return (
										<tr
											key={`${demo.leadId}-${demo.attempt}`}
											className="border-b border-gray-100 text-gray-700 transition-colors hover:bg-slate-50"
										>
											<th
												scope="row"
												className="border-l-[3px] border-l-violet-300 py-3.5 pl-3 pr-6 text-left"
											>
												<div className="flex items-center gap-3">
													<span
														aria-hidden="true"
														className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-violet-100 text-xs font-bold text-violet-700"
													>
														{demo.leadName?.[0]?.toUpperCase() ?? "?"}
													</span>
													<div>
														{canReadLead ? (
															<Link
																to={`/leads/${demo.leadId}`}
																className="block font-bold leading-tight text-blue-600 hover:underline"
															>
																{name}
															</Link>
														) : (
															<span className="block font-bold leading-tight text-gray-900">
																{name}
															</span>
														)}
														{demo.slNo !== null && (
															<span className="text-[11px] font-normal text-gray-500">
																#{demo.slNo}
															</span>
														)}
													</div>
												</div>
											</th>
											<td className="px-4 py-3.5 font-medium">
												{demo.level ?? "?"}
											</td>
											<td className="px-4 py-3.5">
												{demo.courseType === "INDIVIDUAL"
													? "Individual"
													: demo.courseType === "GROUP"
														? "Group"
														: "?"}
											</td>
											<td className="px-4 py-3.5">{demo.sales?.name ?? "?"}</td>
											<td className="whitespace-nowrap px-4 py-3.5">
												<span className="inline-flex rounded-full bg-gray-100 px-2.5 py-1 text-[11px] font-semibold text-gray-600">
													Demo {demo.attempt}
												</span>
											</td>
											<td className="whitespace-nowrap px-4 py-3.5">
												{formatDetailDate(demo[metric.dateField])}
											</td>
											{metric.id !== "requests" && (
												<>
													<td className="whitespace-nowrap px-4 py-3.5">
														{formatDetailDate(demo.scheduledFor)}
													</td>
													<td className="px-4 py-3.5">
														{demo.mentor?.name ?? "?"}
													</td>
												</>
											)}
											<td className="px-4 py-3.5">
												{demo.coordinator?.name ?? "?"}
											</td>
										</tr>
									);
								})}
							</tbody>
						</table>
					</div>
				)}
			</div>
		</div>
	);
}

function TeamPerformance({
	counsellors,
	activity,
}: {
	counsellors: Map<string, string>;
	activity: DemoGroups;
}) {
	const totals = new Map([...counsellors.keys()].map((id) => [id, [0, 0, 0]]));
	activity.forEach((demos, index) => {
		for (const demo of demos) {
			if (!demo.coordinator) continue;
			const counts = totals.get(demo.coordinator.id);
			if (counts) counts[index] = (counts[index] ?? 0) + 1;
		}
	});
	const highest = Math.max(1, ...[...totals.values()].flat());
	const ordered = [...counsellors].sort((a, b) => a[1].localeCompare(b[1]));

	return (
		<section aria-labelledby="team-performance" className={panelClass}>
			<h2
				id="team-performance"
				className="text-base font-semibold tracking-tight text-slate-900"
			>
				Team Performance
			</h2>
			{ordered.length === 0 ? (
				<p className="text-sm text-gray-600">No counsellors to show.</p>
			) : (
				<div className="overflow-x-auto rounded-xl border border-gray-200">
					<table aria-labelledby="team-performance" className="w-full text-sm">
						<thead className="bg-gray-50 text-gray-600">
							<tr>
								<th scope="col" className="px-3 py-1.5 text-left font-semibold">
									Counsellor
								</th>
								<th
									scope="col"
									className="px-3 py-1.5 text-right font-semibold"
								>
									Requested
								</th>
								<th
									scope="col"
									className="px-3 py-1.5 text-right font-semibold"
								>
									Assigned
								</th>
								<th
									scope="col"
									className="px-3 py-1.5 text-right font-semibold"
								>
									Completed
								</th>
							</tr>
						</thead>
						<tbody className="divide-y divide-gray-100 border-t border-gray-200">
							{ordered.map(([id, name]) => {
								const counts = totals.get(id);
								return (
									<tr key={id} className="hover:bg-gray-50">
										<th
											scope="row"
											className="px-3 py-1.5 text-left font-medium text-gray-900"
										>
											{name}
										</th>
										{metrics.map(({ id, chartColor }, index) => {
											const count = counts?.[index] ?? 0;
											return (
												<td
													key={id}
													className="min-w-20 px-3 py-1.5 text-right tabular-nums text-slate-700"
												>
													<span className="font-semibold">{count}</span>
													<span
														aria-hidden="true"
														className="mt-1 block h-1.5 overflow-hidden rounded-full bg-slate-100"
													>
														<span
															className="ml-auto block h-full rounded-full"
															style={{
																width: `${(count / highest) * 100}%`,
																backgroundColor: chartColor,
															}}
														/>
													</span>
												</td>
											);
										})}
									</tr>
								);
							})}
						</tbody>
					</table>
				</div>
			)}
		</section>
	);
}

export const DemoReportPage = () => {
	const { token } = useSession();
	const canReadAll = useHasPermission("DEMO_REPORT_READ_ALL");
	const canReadCounsellors = useHasAnyPermission([
		"COUNSELLOR_READ",
		"LEAD_DEMO_REQUEST",
		"LEAD_DEMO_ASSIGN",
	]);
	const directory = useCounsellorsQuery(
		token,
		canReadAll && canReadCounsellors,
	);

	const today = reportDate(new Date());
	const { section, metric } = useParams();
	const [params, setParams] = useSearchParams();
	const search = params.toString();
	const counsellor = params.get("counsellor") || (canReadAll ? "" : "mine");
	const report = useDemoReportQuery(
		token,
		canReadAll && counsellor !== "mine" ? "all" : "mine",
	);
	const courseType = params.get("courseType") ?? "";
	const period =
		periods.find(({ id }) => id === params.get("period"))?.id ?? "today";
	const from = params.get("from") ?? today;
	const to = params.get("to") ?? today;
	const updateFilter = (name: string, value: string) => {
		const next = new URLSearchParams(params);
		next.set(name, value);
		setParams(next, { replace: true });
	};
	const [start, end] = dateRange(period, today, from, to);
	const validRange = Boolean(start && end && start <= end);

	const counsellors = new Map<string, string>();
	for (const user of directory.data?.users ?? []) {
		counsellors.set(user.id, user.name || user.username);
	}

	const current: DemoGroups = [[], [], []];
	const activity: DemoGroups = [[], [], []];
	const occurredInRange = (timestamp: string | null) => {
		if (!validRange || !timestamp) return false;
		const date = reportDate(new Date(timestamp));
		return date >= start && date <= end;
	};

	for (const demo of report.data?.demos ?? []) {
		if (demo.coordinator) {
			counsellors.set(demo.coordinator.id, demo.coordinator.name);
		}
		if (
			counsellor &&
			counsellor !== "mine" &&
			demo.coordinator?.id !== counsellor
		) continue;
		if (courseType && demo.courseType !== courseType) continue;
		if (demo.isLatest) {
			if (demo.leadStatus === "DEMO_REQUEST") current[0].push(demo);
			if (demo.leadStatus === "DEMO_ASSIGNED") current[1].push(demo);
			if (demo.leadStatus === "DEMO_COMPLETED") current[2].push(demo);
		}
		if (occurredInRange(demo.requestedAt)) activity[0].push(demo);
		if (demo.mentor && occurredInRange(demo.assignedAt)) activity[1].push(demo);
		if (occurredInRange(demo.completedAt)) activity[2].push(demo);
	}

	const metricIndex = metrics.findIndex(({ id }) => id === metric);
	const selectedMetric = metrics[metricIndex];
	const groups = section === "current" ? current : activity;
	const selectedRows = groups[metricIndex] ?? [];
	const isDetails = Boolean(section);
	const showDetailHeader =
		isDetails &&
		!report.isPending &&
		!report.isError &&
		selectedMetric &&
		(section === "current" || section === "activity");

	return (
		<div className="mx-auto max-w-7xl space-y-2.5">
			{isDetails && !showDetailHeader && (
				<Link
					to={{ pathname: reportPath, search }}
					className="text-sm font-medium text-blue-700 hover:underline"
				>
					Back to Demo Report
				</Link>
			)}
			{isDetails && !showDetailHeader && (
				<h1 className="text-xl font-bold text-gray-900">
					{isDetails
						? (selectedMetric?.label ?? "Demo Details")
						: "Demo Report"}
				</h1>
			)}
			{!isDetails && (
				<header className="relative overflow-hidden rounded-2xl bg-linear-to-br from-teal-700 via-teal-600 to-emerald-600 px-3 py-2.5 text-white shadow-sm sm:px-4">
					<div
						aria-hidden="true"
						className="pointer-events-none absolute -top-12 -right-12 h-48 w-48 rounded-full bg-white/10"
					/>
					<div
						aria-hidden="true"
						className="pointer-events-none absolute -bottom-16 right-24 h-40 w-40 rounded-full bg-white/10"
					/>
					<div className="relative flex items-center gap-2.5">
						<span className="rounded-lg bg-white/15 p-1.5 text-teal-50">
							<HiCalendarDays aria-hidden="true" className="h-6 w-6" />
						</span>
						<h1 className="text-lg font-bold tracking-tight sm:text-xl">
							Demo Report
						</h1>
					</div>
				</header>
			)}
			{report.isPending ? (
				<p role="status" className="text-sm text-gray-600">
					Loading demo report…
				</p>
			) : report.isError ? (
				<div role="alert" className="flex items-center gap-3 text-sm">
					<p className="text-red-700">Could not load the demo report.</p>
					<button
						type="button"
						className={selectClass}
						onClick={() => void report.refetch()}
					>
						Retry
					</button>
				</div>
			) : isDetails ? (
				selectedMetric && (section === "current" || section === "activity") ? (
					<DemoDetails
						key={`${section}/${metric}`}
						search={search}
						rows={selectedRows}
						metric={selectedMetric}
						section={section}
						dateLabel={
							section === "activity" && validRange
								? start === end
									? start
									: `${start} to ${end}`
								: undefined
						}
					/>
				) : (
					<p className="text-sm text-gray-600">
						Demo report section not found.
					</p>
				)
			) : (
				<>
					<div className="flex flex-wrap items-center gap-2 rounded-xl border border-slate-200 bg-white px-3 py-2">
						<select
							aria-label="Counsellor"
							className={selectClass}
							value={counsellor}
							onChange={(event) =>
								updateFilter("counsellor", event.target.value)
							}
						>
							{canReadAll && <option value="">All Counsellors</option>}
							<option value="mine">Mine</option>
							{[...counsellors]
								.sort((a, b) => a[1].localeCompare(b[1]))
								.map(([id, name]) => (
									<option key={id} value={id}>
										{name}
									</option>
								))}
						</select>
						<select
							aria-label="Course type"
							className={selectClass}
							value={courseType}
							onChange={(event) =>
								updateFilter("courseType", event.target.value)
							}
						>
							<option value="">All Course Types</option>
							<option value="INDIVIDUAL">Individual</option>
							<option value="GROUP">Group</option>
						</select>
					</div>
					<section aria-labelledby="current-demo-counts" className={panelClass}>
						<h2
							id="current-demo-counts"
							className="text-base font-semibold tracking-tight text-slate-900"
						>
							Current Demo Counts
						</h2>
						<DemoCounts rows={current} section="current" search={search} />
					</section>

					<section aria-labelledby="demo-activity" className={panelClass}>
						<div className="flex flex-wrap items-center justify-between gap-3">
							<h2
								id="demo-activity"
								className="text-base font-semibold tracking-tight text-slate-900"
							>
								Demo Activity by Date
							</h2>
							<select
								aria-label="Demo activity timeframe"
								className={selectClass}
								value={period}
								onChange={(event) => updateFilter("period", event.target.value)}
							>
								{periods.map(({ id, label }) => (
									<option key={id} value={id}>
										{label}
									</option>
								))}
							</select>
						</div>
						{period === "custom" && (
							<div className="flex flex-wrap gap-3">
								<label className="flex flex-col gap-1 text-sm text-gray-700">
									From
									<input
										type="date"
										className={selectClass}
										value={from}
										onChange={(event) =>
											updateFilter("from", event.target.value)
										}
									/>
								</label>
								<label className="flex flex-col gap-1 text-sm text-gray-700">
									To
									<input
										type="date"
										className={selectClass}
										value={to}
										onChange={(event) => updateFilter("to", event.target.value)}
									/>
								</label>
							</div>
						)}
						{validRange ? (
							<div className="grid gap-2 lg:grid-cols-[minmax(11rem,15rem)_minmax(0,1fr)]">
								<DemoCounts
									rows={activity}
									section="activity"
									search={search}
								/>
								<DemoActivityChart
									activity={activity}
									start={start}
									end={end}
								/>
							</div>
						) : (
							<p role="status" className="text-sm text-red-700">
								Choose a start date and an end date on or after it.
							</p>
						)}
					</section>
					{canReadAll && !counsellor && validRange && (
						<TeamPerformance counsellors={counsellors} activity={activity} />
					)}
				</>
			)}
		</div>
	);
};

export default DemoReportPage;
