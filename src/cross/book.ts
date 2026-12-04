/**
 * 可重用跨区交接算子：登记相接边后，把发送侧边界出流对齐到接收侧
 * 实际网格覆盖与有证据的接收时段，三相态分别记账。
 *
 * 状态口径：
 * - dispatch  发送侧一次边界出流（幂等编号），进入暂存边界质量；
 * - settlement 不可变的对齐交割批次，行只包含同时取得空间覆盖与时间证据的部分；
 * - pending   对齐剩余部分，按原因可追查，不计入接收域持有量，也不核销出全区。
 *
 * 同一交接重复办理不追加事件、不改账；反向边是另一笔独立迁移。
 */
import { createHash } from 'node:crypto';
import { Mesh, need, total } from '../grid/mesh.js';
import { CapacityError, PHASES } from '../grid/transport.js';
import {
  clipContact, contact, makeClock, overlapLength, sameLine, readCoverage,
  type Clock, type DomainDocument, type DriverDocumentInput, type Interval,
  type LinkSpec, type DispatchInput, type DispatchItemInput,
} from './contract.js';

export type PendingReason = 'outside-time' | 'outside-coverage' | 'no-receiver-window' | 'receiver-coverage';
export const PENDING_REASONS: readonly PendingReason[] = [
  'outside-time', 'outside-coverage', 'no-receiver-window', 'receiver-coverage',
];

export function crossDigest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(sortKeys(value))).digest('hex');
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value as Record<string, unknown>).sort()
      .map(k => [k, sortKeys((value as Record<string, unknown>)[k])]));
  }
  return value;
}

export interface DriverRevision {
  readonly domain: string;
  readonly revision: string;
  readonly seq: number;
  readonly mesh: Mesh;
  readonly clock: Clock;
  readonly document: DomainDocument;
  readonly digest: string;
}

export interface ResolvedLink extends LinkSpec {
  readonly digest: string;
}

export interface DispatchItem {
  readonly seq: number;
  readonly cell: number;
  readonly mass: Float64Array;
}

export interface DispatchRecord {
  readonly id: string;
  readonly seq: number;
  readonly link: string;
  readonly step: number | null;
  readonly interval: Interval;
  readonly arrival: Interval;
  readonly sourceDigest: string | null;
  readonly items: DispatchItem[];
  readonly digest: string;
}

/** 空间稀疏对齐表：发送边界格 -> 接收格的边沿长度权重。 */
export interface SpatialEntry { readonly to: number; readonly weight: number }

interface EdgeInterval { cell: number; lo: number; hi: number }

export class BoundaryMap {
  readonly bytes: number;
  readonly clipped: Interval;
  private readonly source = new Map<number, EdgeInterval>();
  private readonly target: EdgeInterval[] = [];
  private readonly table = new Map<number, SpatialEntry[]>();
  readonly edgeCount: number;

  constructor(readonly link: ResolvedLink, readonly from: Mesh, readonly to: Mesh) {
    const clipped = clipContact(link.contact, link.coverage);
    need(clipped !== null, '边 ' + link.key + ' 的允许覆盖与接触段无交集');
    this.clipped = clipped;
    const c = link.contact;
    const collect = (mesh: Mesh, isSource: boolean): EdgeInterval[] => {
      const found: EdgeInterval[] = [];
      for (let cell = 0; cell < mesh.size; cell++) {
        const r = mesh.at(cell);
        const onLine = c.axis === 'x'
          ? sameLine(r.y0, c.at) || sameLine(r.y1, c.at)
          : sameLine(r.x0, c.at) || sameLine(r.x1, c.at);
        if (!onLine) continue;
        const lo = c.axis === 'x' ? r.x0 : r.y0;
        const hi = c.axis === 'x' ? r.x1 : r.y1;
        if (overlapLength(lo, hi, c.from, c.to) <= 0) continue;
        found.push({ cell, lo, hi });
        if (isSource) this.source.set(cell, { cell, lo, hi });
      }
      return found;
    };
    collect(from, true);
    this.target.push(...collect(to, false));
    let edges = 0;
    for (const [cell, s] of this.source) {
      const entries: SpatialEntry[] = [];
      for (const t of this.target) {
        const overlap = overlapLength(Math.max(s.lo, this.clipped[0]), Math.min(s.hi, this.clipped[1]),
          t.lo, t.hi);
        if (overlap > 1e-12) entries.push({ to: t.cell, weight: overlap / (s.hi - s.lo) });
      }
      const total = entries.reduce((a, e) => a + e.weight, 0);
      need(total <= 1 + 1e-9, '边 ' + link.key + ' 空间对齐权重超过单格边长');
      if (total > 1) {
        const scale = 1 / total;
        for (const e of entries) (e as { weight: number }).weight *= scale;
      }
      this.table.set(cell, entries);
      edges += entries.length;
    }
    this.edgeCount = edges;
    if (edges > link.maxEdges) throw new CapacityError('边 ' + link.key + ' 空间重叠项超过预算');
    // Uint32/number 槽位的保守口径：每项 4+4+8 字节 + Map 开销按 32 计。
    this.bytes = edges * 16 + this.source.size * 48 + this.target.length * 32;
  }

  sourceEdge(cell: number): EdgeInterval | undefined { return this.source.get(cell); }
  entries(cell: number): readonly SpatialEntry[] { return this.table.get(cell) ?? []; }
  /** 发送格边沿落在允许覆盖内的比例。 */
  allowedFraction(cell: number): number {
    const s = this.source.get(cell);
    if (!s) return 0;
    return Math.min(1, overlapLength(s.lo, s.hi, this.clipped[0], this.clipped[1]) / (s.hi - s.lo));
  }
  coveredFraction(cell: number): number {
    return Math.min(1, this.entries(cell).reduce((a, e) => a + e.weight, 0));
  }
}

export interface AllocRow {
  item: number; cell: number; window: number; weight: number;
}
export interface PendingPart {
  item: number; reason: PendingReason; fraction: number;
}

/** 不可变对齐行的紧凑 typed-array 视图，转置伴随直接在此计算。 */
export class AlignmentTable {
  readonly item: Uint32Array;
  readonly cell: Uint32Array;
  readonly window: Uint32Array;
  readonly weight: Float64Array;
  readonly bytes: number;
  constructor(rows: readonly AllocRow[]) {
    this.item = Uint32Array.from(rows.map(r => r.item));
    this.cell = Uint32Array.from(rows.map(r => r.cell));
    this.window = Uint32Array.from(rows.map(r => r.window));
    this.weight = Float64Array.from(rows.map(r => r.weight));
    this.bytes = rows.length * 20;
  }
  get length() { return this.weight.length; }

  /**
   * 接收侧梯度 G 形状为 cells*windows*PHASES，
   * 索引 ((window*cells + cell)*PHASES + phase)；
   * 仅确认行参与转置，在途/待核项的梯度天然为零。
   */
  pullback(receiverGradient: Float64Array, cells: number, windows: number, itemCount: number): Float64Array {
    need(receiverGradient.length === cells * windows * PHASES, '接收梯度形状与对齐窗不符');
    const out = new Float64Array(itemCount * PHASES);
    for (let r = 0; r < this.length; r++) {
      const base = (this.window[r] * cells + this.cell[r]) * PHASES;
      const itemBase = this.item[r] * PHASES;
      const w = this.weight[r];
      for (let p = 0; p < PHASES; p++) out[itemBase + p] += w * receiverGradient[base + p];
    }
    return out;
  }
}

export interface SettlementDoc {
  id: string;
  seq: number;
  link: string;
  edition: number;
  dispatchIds: string[];
  driverFrom: string;
  driverTo: string;
  contractDigest: string;
  driverDigestFrom: string;
  driverDigestTo: string;
  rows: AllocRow[];
  pending: PendingPart[];
  totals: { dispatched: number[]; delivered: number[]; pending: number[] };
  dispatchTotals: Record<string, { dispatched: number[]; delivered: number[]; pending: number[] }>;
  bytes: number;
  digest: string;
}

export interface Settlement extends SettlementDoc {
  table: AlignmentTable;
}

export interface LinkLedgerRow {
  link: string;
  from: string;
  to: string;
  dispatches: number;
  phases: { rain: Bucket; wetSnow: Bucket; ice: Bucket };
  dispatched: number;
  delivered: number;
  pending: number;
  discrepancy: number;
  valid: boolean;
}
export interface Bucket { dispatched: number; delivered: number; pending: number }

export interface StagedRow {
  dispatch: string; link: string; item: number; cell: number;
  reason: PendingReason; fraction: number; mass: number[];
}
export interface PeriodRow {
  settlement: string; dispatch: string; link: string;
  arrival: Interval; window: number; windowInterval: Interval;
  overlap: number; timeFraction: number;
}
export interface ReceivedRow {
  settlement: string; link: string; dispatch: string;
  cell: number; window: number; mass: number[];
}

export interface DispatchDoc {
  id: string;
  seq: number;
  link: string;
  step: number | null;
  interval: [number, number];
  arrival: [number, number];
  sourceDigest: string | null;
  items: Array<{ seq: number; cell: number; mass: number[] }>;
  digest: string;
}

export interface CrossArtifactBody {
  version: 1;
  memory: number;
  seq: number;
  domains: DomainDocument[];
  links: LinkSpec[];
  dispatches: DispatchDoc[];
  settlements: SettlementDoc[];
  active: Record<string, string>;
}

const EPS = 1e-10;
function closeEnough(a: number, b: number) {
  return Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(a), Math.abs(b));
}

export class CrossRegionBook {
  readonly memory: number;
  private readonly drivers = new Map<string, DriverRevision[]>();
  private readonly links = new Map<string, ResolvedLink>();
  private readonly dispatches = new Map<string, DispatchRecord>();
  private readonly itemOwner: string[] = [];
  private readonly settlements: Settlement[] = [];
  private readonly active = new Map<string, string>();
  private seqDispatch = 0;
  private seqSettlement = 0;
  private seqDriver = 0;
  private readonly boundaryCache = new Map<string, BoundaryMap>();
  peakResident = 0;

  constructor(options: { memory?: number } = {}) {
    this.memory = options.memory ?? 64 * 1024 ** 2;
    need(Number.isSafeInteger(this.memory) && this.memory >= 1024 && this.memory <= 2 ** 31,
      '跨区数值预算无效');
  }

  /** 登记某域的一版网格驱动（网格+时钟）；同指纹重复登记返回原版本。 */
  registerDriver(domain: string, doc: DriverDocumentInput): DriverRevision {
    need(typeof domain === 'string' && /^[\p{L}\p{N}_-]{1,60}$/u.test(domain), '域编号无效');
    const mesh = new Mesh(doc.grid.x, doc.grid.y);
    const clock = makeClock(doc.clock);
    const digest = crossDigest({ grid: doc.grid, clock: { origin: clock.origin, durations: [...clock.durations] } });
    const revisions = this.drivers.get(domain) ?? [];
    const existing = revisions.find(r => r.digest === digest);
    if (existing) return existing;
    const revision: DriverRevision = {
      domain, revision: `${domain}#r${revisions.length + 1}`, seq: ++this.seqDriver,
      mesh, clock, document: { id: domain, grid: { x: [...mesh.x], y: [...mesh.y] },
        clock: { origin: clock.origin, durations: [...clock.durations] } },
      digest,
    };
    revisions.push(revision);
    this.drivers.set(domain, revisions);
    return revision;
  }

  latestDriver(domain: string): DriverRevision {
    const revisions = this.drivers.get(domain);
    need(revisions && revisions.length > 0, '计算域 ' + domain + ' 尚未登记网格驱动');
    return revisions[revisions.length - 1]!;
  }

  driver(domain: string, revision?: string): DriverRevision {
    if (!revision) return this.latestDriver(domain);
    const found = this.drivers.get(domain)?.find(r => r.revision === revision);
    need(found !== undefined, '找不到域 ' + domain + ' 的驱动版本 ' + revision);
    return found;
  }

  registerLink(spec: Omit<LinkSpec, 'maxEdges'> & { maxEdges?: number }): ResolvedLink {
    need(!this.links.has(spec.key), '交接边编号重复 ' + spec.key);
    need(this.drivers.has(spec.from) && this.drivers.has(spec.to), '边 ' + spec.key + ' 的域尚未登记驱动');
    const { coverage: rawCoverage, maxEdges: rawMaxEdges, ...rest } = spec;
    const maxEdges = rawMaxEdges ?? 2_000_000;
    const resolved: ResolvedLink = {
      ...rest, maxEdges, contact: contact(spec.contact),
      digest: crossDigest({ ...spec, contact: spec.contact, coverage: rawCoverage ?? null }),
    };
    if (rawCoverage !== undefined) resolved.coverage = readCoverage(rawCoverage);
    this.links.set(spec.key, resolved);
    return resolved;
  }

  getLink(key: string): ResolvedLink {
    const link = this.links.get(key);
    need(link !== undefined, '未登记的交接边 ' + key);
    return link;
  }

  /** 幂等摄入一笔发送侧边界出流；同编号重复办理返回原记录且不改账。 */
  ingestDispatch(input: DispatchInput): { dispatch: DispatchRecord; duplicate: boolean } {
    const existing = this.dispatches.get(input.id);
    if (existing) return { dispatch: existing, duplicate: true };
    const link = this.getLink(input.link);
    const sender = this.latestDriver(link.from);
    let interval: Interval;
    if (input.step !== undefined) {
      need(input.interval === undefined, 'step 与 interval 只能给一个');
      interval = sender.clock.interval(input.step);
    } else if (input.interval) {
      interval = input.interval;
      need(interval[1] > interval[0], '出流时间区间须有正长度');
    } else {
      throw new Error('交接 ' + input.id + ' 须给出 step 或 interval');
    }
    const arrival: Interval = input.arrival ?? interval;
    need(arrival[1] > arrival[0], '到达时间区间须有正长度');
    const items: DispatchItem[] = input.items.map((raw: DispatchItemInput) => {
      const cell = raw.cell;
      need(Number.isInteger(cell) && cell >= 0 && cell < sender.mesh.size, '发送格编号超界');
      const mass = raw.mass instanceof Float64Array ? raw.mass.slice() : Float64Array.from(raw.mass);
      need(mass.length === PHASES && mass.every(v => Number.isFinite(v) && v >= 0), '三相态水量形状或符号不符');
      return { seq: this.itemOwner.length, cell, mass };
    });
    need(items.length > 0, '交接 ' + input.id + ' 没有出流项');
    const record: DispatchRecord = {
      id: input.id, seq: ++this.seqDispatch, link: input.link,
      step: input.step === undefined ? null : input.step, interval: [...interval] as Interval,
      arrival: [...arrival] as Interval, sourceDigest: input.sourceDigest ?? null, items,
      digest: crossDigest({ id: input.id, link: input.link, interval, arrival,
        sourceDigest: input.sourceDigest ?? null,
        items: items.map(i => ({ cell: i.cell, mass: [...i.mass] })) }),
    };
    for (const item of items) this.itemOwner.push(record.id);
    this.dispatches.set(record.id, record);
    return { dispatch: record, duplicate: false };
  }

  private boundaryMap(link: ResolvedLink, toRevision: DriverRevision): BoundaryMap {
    const key = `${link.key}|${toRevision.revision}`;
    let map = this.boundaryCache.get(key);
    if (!map) {
      const fromRevision = this.latestDriver(link.from);
      map = new BoundaryMap(link, fromRevision.mesh, toRevision.mesh);
      this.boundaryCache.set(key, map);
    }
    return map;
  }

  /**
   * 对齐一批交接（默认全部尚无生效交割的交接）。
   * 已存在生效交割的交接默认跳过——重复办理不改账；不同边分组为不同批次。
   */
  settle(options: { dispatchIds?: string[]; id?: string; driverTo?: string; driverFrom?: string } = {}): Settlement[] {
    const ids = options.dispatchIds ?? [...this.dispatches.keys()];
    const targets = ids.map(id => {
      const d = this.dispatches.get(id);
      need(d !== undefined, '找不到交接 ' + id);
      return d;
    });
    const fresh = targets.filter(d => !this.active.has(d.id));
    need(fresh.length > 0, '指定交接均已办理交割；如需按新驱动重算请用 realign');
    const groups = new Map<string, DispatchRecord[]>();
    for (const d of fresh) {
      const group = groups.get(d.link) ?? [];
      group.push(d);
      groups.set(d.link, group);
    }
    const out: Settlement[] = [];
    for (const group of groups.values()) {
      out.push(this.alignBatch(group, {
        id: options.id && groups.size === 1 ? options.id : undefined,
        driverTo: options.driverTo, driverFrom: options.driverFrom,
      }));
    }
    return out;
  }

  /**
   * 用指定/最新驱动把一笔已交割交接重新对齐为新批次并立即生效；
   * 历史批次保留可查，可用 activate(旧批次 id) 切回当时账。
   */
  realign(dispatchId: string, options: { id?: string; driverTo?: string; driverFrom?: string } = {}): Settlement {
    const d = this.dispatches.get(dispatchId);
    need(d !== undefined, '找不到交接 ' + dispatchId);
    return this.alignBatch([d], options);
  }

  activate(settlementId: string): void {
    const s = this.settlements.find(x => x.id === settlementId);
    need(s !== undefined, '找不到交割批次 ' + settlementId);
    for (const id of s.dispatchIds) this.active.set(id, s.id);
  }

  /**
   * 接收侧晚到新网格驱动时，把指向该域的每条边的全部交接按最新驱动
   * 重新对齐为新批次并生效；历史批次原样保留，可按当时输入复算。
   */
  realignDomain(domainId: string, options: { driverTo?: string } = {}): Settlement[] {
    const target = this.driver(domainId, options.driverTo).revision;
    const out: Settlement[] = [];
    for (const link of [...this.links.values()].filter(l => l.to === domainId)) {
      const ids = [...this.dispatches.values()].filter(d => d.link === link.key).map(d => d.id);
      if (ids.length === 0) continue;
      const list = ids.map(id => this.dispatches.get(id)!);
      out.push(this.alignBatch(list, { driverTo: target }));
    }
    need(out.length > 0, '域 ' + domainId + ' 没有可重算的入边交接');
    return out;
  }

  private alignBatch(dispatchList: DispatchRecord[], options: {
    id?: string; driverTo?: string; driverFrom?: string;
  }): Settlement {
    const firstLink = this.getLink(dispatchList[0]!.link);
    for (const d of dispatchList) need(d.link === firstLink.key, '一个交割批次只能属于同一条边');
    const link = firstLink;
    const fromRev = this.driver(link.from, options.driverFrom);
    const toRev = this.driver(link.to, options.driverTo);
    const map = this.boundaryMap(link, toRev);

    const rows: AllocRow[] = [];
    const pending: PendingPart[] = [];
    const dispatchTotals: SettlementDoc['dispatchTotals'] = {};
    const totals = { dispatched: [0, 0, 0], delivered: [0, 0, 0], pending: [0, 0, 0] as number[] };

    for (const d of dispatchList) {
      const dt = { dispatched: [0, 0, 0], delivered: [0, 0, 0], pending: [0, 0, 0] as number[] };
      // 时间证据：到达区间与允许交换时间、接收域时钟各半开窗的重叠。
      const allowed = intersectInterval(d.arrival, link.time);
      const arrivalLength = d.arrival[1] - d.arrival[0];
      const timeParts: { window: number; fraction: number; overlap: number; interval: Interval }[] = [];
      let coveredTime = 0;
      if (allowed) {
        for (let w = 0; w < toRev.clock.steps; w++) {
          const wi = toRev.clock.interval(w);
          const ov = overlapLength(allowed[0], allowed[1], wi[0], wi[1]);
          if (ov > 1e-12) {
            timeParts.push({ window: w, fraction: ov / arrivalLength, overlap: ov, interval: wi });
            coveredTime += ov;
          }
        }
      }
      const allowedFraction = allowed ? (allowed[1] - allowed[0]) / arrivalLength : 0;
      const coveredFraction = coveredTime / arrivalLength;
      need(coveredFraction <= allowedFraction + 1e-9, '时间重叠计算异常');

      for (const item of d.items) {
        for (let p = 0; p < PHASES; p++) {
          dt.dispatched[p] += item.mass[p];
          totals.dispatched[p] += item.mass[p];
        }
        const sAllowed = map.allowedFraction(item.cell);
        const spatial = map.entries(item.cell);
        const sCovered = Math.min(1, spatial.reduce((a, e) => a + e.weight, 0));
        // 行：空间权重 × 时间权重；按确定性顺序追加。
        for (const se of spatial) {
          for (const tp of timeParts) {
            rows.push({ item: item.seq, cell: se.to, window: tp.window, weight: se.weight * tp.fraction });
          }
        }
        const confirmedFraction = sCovered * coveredFraction;
        // 待核原因的确定性瀑布拆分，五份之和恰为 1。
        const parts: Array<[PendingReason, number]> = [
          ['outside-time', Math.max(0, 1 - allowedFraction)],
        ];
        const r1 = allowedFraction;
        parts.push(['outside-coverage', r1 * Math.max(0, 1 - sAllowed)]);
        const r2 = r1 * sAllowed;
        const timeCond = allowedFraction > EPS ? Math.min(1, coveredFraction / allowedFraction) : 0;
        parts.push(['no-receiver-window', r2 * Math.max(0, 1 - timeCond)]);
        const r3 = r2 * timeCond;
        const spaceCond = sAllowed > EPS ? Math.min(1, sCovered / sAllowed) : 0;
        parts.push(['receiver-coverage', r3 * Math.max(0, 1 - spaceCond)]);
        for (const [reason, fraction] of parts) {
          if (fraction > 1e-12) pending.push({ item: item.seq, reason, fraction });
        }
        for (let p = 0; p < PHASES; p++) {
          const delivered = item.mass[p] * confirmedFraction;
          dt.delivered[p] += delivered;
          dt.pending[p] += item.mass[p] - delivered;
          totals.delivered[p] += delivered;
          totals.pending[p] += item.mass[p] - delivered;
        }
      }
      dispatchTotals[d.id] = dt;
    }

    rows.sort((a, b) => a.item - b.item || a.cell - b.cell || a.window - b.window);
    pending.sort((a, b) => a.item - b.item || a.reason.localeCompare(b.reason));

    const table = new AlignmentTable(rows);
    const scratch = toRev.mesh.size * PHASES * 8 + this.itemOwner.length * PHASES * 8;
    const resident = this.residentBytes() + table.bytes + scratch;
    if (resident > this.memory) {
      throw new CapacityError(`跨区交接数值预算不足：需要约 ${resident} 字节，预算 ${this.memory} 字节`);
    }
    this.peakResident = Math.max(this.peakResident, resident);

    const id = options.id ?? `ST-${String(++this.seqSettlement).padStart(4, '0')}`;
    need(!this.settlements.some(s => s.id === id), '交割批次编号重复 ' + id);
    const doc: SettlementDoc = {
      id, seq: this.seqSettlement, link: link.key,
      edition: this.settlements.filter(s => s.link === link.key).length + 1,
      dispatchIds: dispatchList.map(d => d.id),
      driverFrom: fromRev.revision, driverTo: toRev.revision,
      contractDigest: link.digest,
      driverDigestFrom: fromRev.digest, driverDigestTo: toRev.digest,
      rows, pending, totals, dispatchTotals, bytes: table.bytes,
      digest: '',
    };
    doc.digest = crossDigest(withoutDigest(doc));
    const settlement: Settlement = { ...doc, table };
    this.settlements.push(settlement);
    for (const d of dispatchList) this.active.set(d.id, id);
    return settlement;
  }

  residentBytes(): number {
    return this.settlements.reduce((a, s) => a + s.table.bytes, 0);
  }

  /** 当前生效的交割批次（每个批次的全部交接都指向它时才算生效）。 */
  private activeSettlements(): Settlement[] {
    return this.settlements.filter(s => s.dispatchIds.every(id => this.active.get(id) === s.id));
  }

  budgetReport() {
    const tables = this.settlements.reduce((a, s) => a + s.table.bytes, 0);
    const maps = [...this.boundaryCache.values()].reduce((a, m) => a + m.bytes, 0);
    return { limit: this.memory, resident: tables + maps, tables, boundaryMaps: maps, peak: this.peakResident,
      settlements: this.settlements.length, rows: this.settlements.reduce((a, s) => a + s.table.length, 0) };
  }

  settlement(id: string): Settlement {
    const s = this.settlements.find(x => x.id === id);
    need(s !== undefined, '找不到交割批次 ' + id);
    return s;
  }

  dispatch(id: string): DispatchRecord {
    const d = this.dispatches.get(id);
    need(d !== undefined, '找不到交接 ' + id);
    return d;
  }

  /** 全局交接项序号 -> 所属交接编号。 */
  itemOwnerOf(seq: number): string {
    const owner = this.itemOwner[seq];
    need(owner !== undefined, '交接项序号超界 ' + seq);
    return owner;
  }

  itemAtSeq(seq: number): DispatchItem { return this.itemBySeq(seq); }

  activeSettlement(dispatchId: string): Settlement | undefined {
    const id = this.active.get(dispatchId);
    return id ? this.settlements.find(s => s.id === id) : undefined;
  }

  allSettlements(): readonly Settlement[] { return this.settlements; }
  allDispatches(): readonly DispatchRecord[] { return [...this.dispatches.values()]; }
  allLinks(): readonly ResolvedLink[] { return [...this.links.values()]; }

  /** 每条边按当前生效交割汇总守恒账：出流 = 已收下 + 待核。 */
  ledger(): LinkLedgerRow[] {
    return [...this.links.values()].map(link => {
      const dispatches = [...this.dispatches.values()].filter(d => d.link === link.key);
      const phases = PHASE_KEYS.map(() => ({ dispatched: 0, delivered: 0, pending: 0 }));
      for (const d of dispatches) {
        const s = this.activeSettlement(d.id);
        const dt = s?.dispatchTotals[d.id];
        for (let p = 0; p < PHASES; p++) {
          phases[p].dispatched += total(d.items.map(i => i.mass[p]));
          if (dt) { phases[p].delivered += dt.delivered[p]; phases[p].pending += dt.pending[p]; }
          else phases[p].pending += total(d.items.map(i => i.mass[p]));
        }
      }
      const sum = (b: Bucket) => b.dispatched + b.delivered + b.pending;
      const dispatched = phases.reduce((a, b) => a + b.dispatched, 0);
      const delivered = phases.reduce((a, b) => a + b.delivered, 0);
      const pending = phases.reduce((a, b) => a + b.pending, 0);
      const discrepancy = dispatched - delivered - pending;
      return { link: link.key, from: link.from, to: link.to, dispatches: dispatches.length,
        phases: { rain: phases[0], wetSnow: phases[1], ice: phases[2] },
        dispatched, delivered, pending, discrepancy,
        valid: closeEnough(discrepancy, 0) && phases.every(b => closeEnough(b.dispatched, b.delivered + b.pending)) };
    });
  }

  systemLedger() {
    const rows = this.ledger();
    const pick = (k: 'dispatched' | 'delivered' | 'pending') => rows.reduce((a, r) => a + r[k], 0);
    const dispatched = pick('dispatched'), delivered = pick('delivered'), pending = pick('pending');
    return { links: rows.length, dispatched, delivered, staged: pending,
      discrepancy: dispatched - delivered - pending,
      valid: rows.every(r => r.valid) && closeEnough(dispatched, delivered + pending),
      note: '待核/在途质量仍在跨区暂存账，不计入任何接收域持有，也未核销出全区' };
  }

  /**
   * 接收域按格、按相态的已持有量（只含生效交割的确认行）。
   * 默认按该域最新驱动的网格出账；指定 revision 时按当时驱动网格出账。
   * 待核/在途部分没有对齐行，绝不进入此账。
   */
  receiverCredits(domainId: string, revision?: string): Float64Array {
    const driver = this.driver(domainId, revision);
    const out = new Float64Array(driver.mesh.size * PHASES);
    for (const s of this.settlements) {
      if (s.driverTo !== driver.revision) continue;
      if (!s.dispatchIds.every(id => this.active.get(id) === s.id)) continue;
      this.accumulateRows(s, out);
    }
    return out;
  }

  /** 每个驱动版本各自的接收持有账，避免新旧网格格号混用。 */
  creditsByRevision(domainId: string): Array<{ revision: string; cells: number; credits: Float64Array }> {
    return this.driverRevisions(domainId).map(r => ({
      revision: r.revision, cells: r.mesh.size, credits: this.receiverCredits(domainId, r.revision),
    }));
  }

  driverRevisions(domainId: string): readonly DriverRevision[] {
    const revisions = this.drivers.get(domainId);
    need(revisions && revisions.length > 0, '计算域 ' + domainId + ' 尚未登记网格驱动');
    return revisions;
  }

  private accumulateRows(s: Settlement, out: Float64Array) {
    for (let r = 0; r < s.table.length; r++) {
      const item = this.itemBySeq(s.table.item[r]);
      const base = s.table.cell[r] * PHASES;
      const w = s.table.weight[r];
      for (let p = 0; p < PHASES; p++) out[base + p] += w * item.mass[p];
    }
  }

  private itemBySeq(seq: number): DispatchItem {
    const ownerId = this.itemOwner[seq];
    const d = this.dispatches.get(ownerId)!;
    return d.items.find(i => i.seq === seq)!;
  }

  /** 生效交割的逐行接收明细（格 × 接收时段 × 相态）。 */
  receivedRows(settlementId?: string): ReceivedRow[] {
    const out: ReceivedRow[] = [];
    const list = settlementId ? [this.settlement(settlementId)] : this.settlements.filter(s =>
      s.dispatchIds.every(id => this.active.get(id) === s.id));
    for (const s of list) {
      const byDispatch = new Map<number, string>();
      for (const dId of s.dispatchIds) {
        const d = this.dispatches.get(dId)!;
        for (const it of d.items) byDispatch.set(it.seq, dId);
      }
      for (let r = 0; r < s.table.length; r++) {
        const item = this.itemBySeq(s.table.item[r]);
        const mass = [0, 0, 0];
        for (let p = 0; p < PHASES; p++) mass[p] = s.table.weight[r] * item.mass[p];
        out.push({ settlement: s.id, link: s.link, dispatch: byDispatch.get(s.table.item[r])!,
          cell: s.table.cell[r], window: s.table.window[r], mass });
      }
    }
    return out;
  }

  /** 暂存边界质量台账：每笔出流在跨区暂存中的三相态处置（已交割/待核）。 */
  staging(): Array<{
    dispatch: string; link: string; interval: Interval; arrival: Interval; sourceDigest: string | null;
    phases: { rain: Bucket; wetSnow: Bucket; ice: Bucket }; total: number;
  }> {
    return [...this.dispatches.values()].map(d => {
      const s = this.activeSettlement(d.id);
      const dt = s?.dispatchTotals[d.id];
      const buckets = PHASE_KEYS.map(p => {
        const dispatched = total(d.items.map(i => i.mass[p]));
        return { dispatched,
          delivered: dt ? dt.delivered[p]! : 0,
          pending: dt ? dt.pending[p]! : dispatched };
      });
      return { dispatch: d.id, link: d.link, interval: [...d.interval] as Interval,
        arrival: [...d.arrival] as Interval, sourceDigest: d.sourceDigest,
        phases: { rain: buckets[0]!, wetSnow: buckets[1]!, ice: buckets[2]! },
        total: buckets.reduce((a, b) => a + b.dispatched, 0) };
    });
  }

  /** 待核部分逐项可查：原因、比例与三相态质量。默认只看当前生效批次。 */
  staged(settlementId?: string): StagedRow[] {
    const out: StagedRow[] = [];
    const list = settlementId ? [this.settlement(settlementId)] : this.activeSettlements();
    for (const s of list) {
      for (const part of s.pending) {
        const item = this.itemBySeq(part.item);
        const owner = this.itemOwner[part.item];
        out.push({ dispatch: owner, link: s.link, item: part.item, cell: item.cell,
          reason: part.reason, fraction: part.fraction,
          mass: [item.mass[0] * part.fraction, item.mass[1] * part.fraction, item.mass[2] * part.fraction] });
      }
    }
    return out;
  }

  /** 已经对齐的时段：每笔交割与接收窗的重叠区间和时间权重。默认只看生效批次。 */
  periods(settlementId?: string): PeriodRow[] {
    const out: PeriodRow[] = [];
    const list = settlementId ? [this.settlement(settlementId)] : this.activeSettlements();
    for (const s of list) {
      const link = this.getLink(s.link);
      const toRev = this.driver(link.to, s.driverTo);
      const seen = new Set<string>();
      for (const row of s.rows) {
        const key = `${s.id}|${row.item}|${row.window}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const dId = this.itemOwner[row.item];
        const d = this.dispatches.get(dId)!;
        const wi = toRev.clock.interval(row.window);
        const allowed = intersectInterval(d.arrival, link.time);
        const ov = allowed ? overlapLength(allowed[0], allowed[1], wi[0], wi[1]) : 0;
        out.push({ settlement: s.id, dispatch: dId, link: s.link, arrival: d.arrival,
          window: row.window, windowInterval: wi, overlap: ov,
          timeFraction: ov / (d.arrival[1] - d.arrival[0]) });
      }
    }
    return out;
  }

  /** 导出可独立读取的恢复体（普通 JSON 数据，不含 typed 数组）。 */
  snapshot(): CrossArtifactBody {
    return {
      version: 1, memory: this.memory, seq: this.seqDispatch + this.seqSettlement,
      domains: [...this.drivers.values()].flatMap(revs => revs.map(r => r.document)),
      links: [...this.links.values()].map(({ digest: _d, ...spec }) => spec),
      dispatches: [...this.dispatches.values()].map(d => ({
        id: d.id, seq: d.seq, link: d.link, step: d.step,
        interval: [...d.interval] as [number, number], arrival: [...d.arrival] as [number, number],
        sourceDigest: d.sourceDigest,
        items: d.items.map(i => ({ seq: i.seq, cell: i.cell, mass: [...i.mass] })),
        digest: d.digest,
      })),
      settlements: this.settlements.map(({ table: _t, ...doc }) => doc),
      active: Object.fromEntries(this.active),
    };
  }

  /** 从恢复体重建算子并恢复 typed 对齐表。 */
  static fromArtifact(body: CrossArtifactBody): CrossRegionBook {
    need(body.version === 1, '跨区制品版本无法识别');
    const book = new CrossRegionBook({ memory: body.memory });
    for (const doc of body.domains) book.registerDriver(doc.id, doc);
    for (const spec of body.links) {
      book.registerLink({ ...spec, contact: contact(spec.contact),
        coverage: spec.coverage === undefined ? undefined : readCoverage(spec.coverage) });
    }
    for (const d of body.dispatches) {
      book.ingestDispatch({ id: d.id, link: d.link, interval: d.interval, arrival: d.arrival,
        sourceDigest: d.sourceDigest ?? undefined,
        items: d.items.map(i => ({ cell: i.cell, mass: i.mass })) });
    }
    for (const doc of body.settlements) {
      const settlement: Settlement = { ...doc, table: new AlignmentTable(doc.rows) };
      book.settlements.push(settlement);
      book.seqSettlement = Math.max(book.seqSettlement, doc.seq);
    }
    for (const [id, sId] of Object.entries(body.active)) book.active.set(id, sId);
    book.peakResident = book.residentBytes();
    return book;
  }

  /** 用存档的当时驱动与规程重算全部交割，核对行与汇总指纹。 */
  replay(): { consistent: boolean; differences: string[] } {
    const differences: string[] = [];
    for (const s of this.settlements) {
      const link = this.getLink(s.link);
      const fromRev = this.driver(link.from, s.driverFrom);
      const toRev = this.driver(link.to, s.driverTo);
      const map = new BoundaryMap(link, fromRev.mesh, toRev.mesh);
      const batch = s.dispatchIds.map(id => this.dispatches.get(id)!);
      const recomputed = recomputeRows(batch, link, toRev, map);
      const storedRows = canonicalRows(s.rows);
      const freshRows = canonicalRows(recomputed.rows);
      if (storedRows !== freshRows) differences.push(`settlement:${s.id}:rows`);
      for (const key of Object.keys(s.dispatchTotals)) {
        const fresh = recomputed.dispatchTotals[key];
        const old = s.dispatchTotals[key];
        if (!fresh || !old) {
          differences.push(`settlement:${s.id}:totals:${key}`);
        } else {
          const mismatch = fresh.dispatched.some((v, p) => !closeEnough(v, old.dispatched[p] ?? 0))
            || fresh.delivered.some((v, p) => !closeEnough(v, old.delivered[p] ?? 0))
            || fresh.pending.some((v, p) => !closeEnough(v, old.pending[p] ?? 0));
          if (mismatch) differences.push(`settlement:${s.id}:totals:${key}`);
        }
      }
      const expectedDigest = crossDigest(settlementDocWithoutDigest(s));
      if (expectedDigest !== s.digest) differences.push(`settlement:${s.id}:digest`);
    }
    return { consistent: differences.length === 0, differences };
  }
}

const PHASE_KEYS = [0, 1, 2] as const;

function intersectInterval(a: Interval, b: Interval): Interval | null {
  const lo = Math.max(a[0], b[0]), hi = Math.min(a[1], b[1]);
  return hi - lo > 1e-12 ? [lo, hi] : null;
}

function withoutDigest<T extends { digest?: string }>(doc: T): Omit<T, 'digest'> {
  const { digest: _digest, ...rest } = doc;
  return rest;
}

/** 取交割批次的纯文档部分（去掉 typed 对齐表与指纹），用于复算指纹。 */
function settlementDocWithoutDigest(s: Settlement): Omit<SettlementDoc, 'digest'> {
  const { table: _table, digest: _digest, ...doc } = s;
  return doc;
}

function canonicalRows(rows: readonly AllocRow[]): string {
  return JSON.stringify([...rows].sort((a, b) => a.item - b.item || a.cell - b.cell || a.window - b.window)
    .map(r => [r.item, r.cell, r.window, Number(r.weight.toPrecision(15))]));
}

/** 重算一个批次的行与汇总（与 alignBatch 同一套口径，供复算核对）。 */
function recomputeRows(dispatchList: DispatchRecord[], link: ResolvedLink,
  toRev: DriverRevision, map: BoundaryMap) {
  const rows: AllocRow[] = [];
  const dispatchTotals: SettlementDoc['dispatchTotals'] = {};
  for (const d of dispatchList) {
    const dt = { dispatched: [0, 0, 0], delivered: [0, 0, 0], pending: [0, 0, 0] as number[] };
    const allowed = intersectInterval(d.arrival, link.time);
    const arrivalLength = d.arrival[1] - d.arrival[0];
    const timeParts: { window: number; fraction: number }[] = [];
    if (allowed) {
      for (let w = 0; w < toRev.clock.steps; w++) {
        const wi = toRev.clock.interval(w);
        const ov = overlapLength(allowed[0], allowed[1], wi[0], wi[1]);
        if (ov > 1e-12) timeParts.push({ window: w, fraction: ov / arrivalLength });
      }
    }
    const coveredFraction = timeParts.reduce((a, t) => a + t.fraction, 0);
    for (const item of d.items) {
      for (let p = 0; p < PHASES; p++) dt.dispatched[p] += item.mass[p];
      const sCovered = Math.min(1, map.entries(item.cell).reduce((a, e) => a + e.weight, 0));
      for (const se of map.entries(item.cell)) for (const tp of timeParts)
        rows.push({ item: item.seq, cell: se.to, window: tp.window, weight: se.weight * tp.fraction });
      const confirmed = sCovered * coveredFraction;
      for (let p = 0; p < PHASES; p++) {
        dt.delivered[p] += item.mass[p] * confirmed;
        dt.pending[p] += item.mass[p] * (1 - confirmed);
      }
    }
    dispatchTotals[d.id] = dt;
  }
  rows.sort((a, b) => a.item - b.item || a.cell - b.cell || a.window - b.window);
  return { rows, dispatchTotals };
}

/** 从完整规程构造并完成首次对齐的便捷入口。 */
export function createBookFromSpec(spec: {
  memory: number;
  domains: Array<{ id: string; document?: DomainDocument; mesh: Mesh; clock: Clock }>;
  links: LinkSpec[];
  dispatches: DispatchInput[];
}, settleNow = true): CrossRegionBook {
  const book = new CrossRegionBook({ memory: spec.memory });
  for (const d of spec.domains) {
    book.registerDriver(d.id, d.document ?? {
      id: d.id, grid: { x: [...d.mesh.x], y: [...d.mesh.y] },
      clock: { origin: d.clock.origin, durations: [...d.clock.durations] },
    });
  }
  for (const link of spec.links) book.registerLink(link);
  for (const d of spec.dispatches) book.ingestDispatch(d);
  if (settleNow && spec.dispatches.length > 0) book.settle();
  return book;
}

export { CapacityError };
