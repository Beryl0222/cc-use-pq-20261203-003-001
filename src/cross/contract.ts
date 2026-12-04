/**
 * 跨区交接的合同层：共享时间轴、相接边几何与调用方登记的规程。
 *
 * 两个计算域各有网格和时间划分；全局时间用同一坐标（各域时钟可带 origin）。
 * 相接边登记为正交网格上的轴对齐线段，空间对齐按边沿长度重叠分配，
 * 时间对齐按半开区间重叠分配，相态始终保留雨、湿雪、冰三份。
 */
import { Mesh, need, number, integer, object, text, vector, list, type Rect } from '../grid/mesh.js';
import { PHASES, names } from '../grid/transport.js';

export const PHASE_NAMES = names;
export type PhaseName = typeof names[number];

/** 时间轴上的一个半开区间 [start,end)。 */
export type Interval = readonly [number, number];

export interface Clock {
  readonly origin: number;
  readonly durations: readonly number[];
  readonly edges: readonly number[];
  readonly steps: number;
  interval(step: number): Interval;
}

export function makeClock(raw: unknown): Clock {
  const d = object(raw, ['durations'], ['origin']);
  const origin = number(d.origin ?? 0, '时钟原点', -1e9, 1e9);
  const durations = list(d.durations, '时间步长', 1, 400, v => number(v, '时间步长', 1e-9, 1e6));
  const edges = new Array<number>(durations.length + 1);
  edges[0] = origin;
  for (let i = 0; i < durations.length; i++) edges[i + 1] = edges[i] + durations[i];
  return {
    origin, durations, edges, steps: durations.length,
    interval(step: number): Interval {
      need(Number.isInteger(step) && step >= 0 && step < durations.length, '接收时段步号超界');
      return [edges[step], edges[step + 1]] as const;
    },
  };
}

/** 两个半开区间的重叠长度；不相交为 0。 */
export function overlapLength(a0: number, a1: number, b0: number, b1: number): number {
  return Math.max(0, Math.min(a1, b1) - Math.max(a0, b0));
}

export function intervalOverlap(a: Interval, b: Interval): number {
  return overlapLength(a[0], a[1], b[0], b[1]);
}

/** 轴对齐相接边：axis='x' 表示水平线 y=at（沿 x 从 from 到 to）。 */
export interface Contact {
  readonly axis: 'x' | 'y';
  readonly at: number;
  readonly from: number;
  readonly to: number;
}

export function contact(raw: unknown): Contact {
  const d = object(raw, ['axis', 'at', 'from', 'to']);
  const axis = d.axis;
  need(axis === 'x' || axis === 'y', '相接边方向须为 x 或 y');
  const at = number(d.at, '相接边固定坐标', -1e8, 1e8);
  const from = number(d.from, '相接边起点', -1e8, 1e8);
  const to = number(d.to, '相接边终点', -1e8, 1e8);
  need(to - from >= 1e-5, '相接边长度不得小于 0.00001');
  return Object.freeze({ axis, at, from, to });
}

/** 沿接触轴的区间 [lo,hi]。 */
export function axisInterval(c: Contact): { lo: number; hi: number; fixed: number } {
  return c.axis === 'x' ? { lo: c.from, hi: c.to, fixed: c.at }
    : { lo: c.from, hi: c.to, fixed: c.at };
}

const EDGE_TOL = 1e-9;
export function sameLine(coordinate: number, line: number): boolean {
  return Math.abs(coordinate - line) <= EDGE_TOL * Math.max(1, Math.abs(coordinate), Math.abs(line));
}

/**
 * 允许覆盖范围：两数表示沿相接轴的区间；四数表示共享坐标中的矩形，
 * 接触段被矩形裁剪。缺省为整条接触段。
 */
export type Coverage = readonly [number, number] | readonly [number, number, number, number];

export function readCoverage(raw: unknown): Coverage | undefined {
  if (raw === undefined) return undefined;
  if (Array.isArray(raw) && raw.length === 2) {
    const [lo, hi] = list(raw, '覆盖范围', 2, 2, v => number(v, '覆盖范围', -1e8, 1e8));
    need(hi - lo >= 1e-5, '覆盖区间须有正长度');
    return [lo, hi] as const;
  }
  if (Array.isArray(raw) && raw.length === 4) {
    const r = list(raw, '覆盖矩形', 4, 4, v => number(v, '覆盖矩形坐标', -1e8, 1e8));
    need(r[2] > r[0] && r[3] > r[1], '覆盖矩形面积须大于零');
    return [r[0], r[1], r[2], r[3]] as const;
  }
  throw new Error('覆盖范围须为两数区间或四数矩形');
}

/** 把接触段裁剪到允许覆盖范围，返回沿轴区间；无交集返回 null。 */
export function clipContact(c: Contact, coverage: Coverage | undefined): Interval | null {
  const along = axisInterval(c);
  if (!coverage) return [along.lo, along.hi];
  if (coverage.length === 2) {
    const [lo, hi] = coverage;
    const a = Math.max(along.lo, lo), b = Math.min(along.hi, hi);
    return b - a > 0 ? [a, b] : null;
  }
  const [x0, y0, x1, y1] = coverage as readonly number[];
  let lo = along.lo, hi = along.hi;
  if (c.axis === 'x') {
    // 水平边 y=c.at：固定坐标须落在矩形的 y 范围内，沿轴 x 裁到 [x0,x1]。
    if (c.at < y0 || c.at > y1) return null;
    lo = Math.max(lo, x0); hi = Math.min(hi, x1);
  } else {
    // 竖直边 x=c.at：固定坐标须落在矩形的 x 范围内，沿轴 y 裁到 [y0,y1]。
    if (c.at < x0 || c.at > x1) return null;
    lo = Math.max(lo, y0); hi = Math.min(hi, y1);
  }
  return hi - lo > 0 ? [lo, hi] : null;
}

export interface DomainSpec {
  id: string;
  mesh: Mesh;
  clock: Clock;
  document: DomainDocument;
}

export interface DomainDocument {
  id: string;
  grid: { x: number[]; y: number[] };
  clock: { origin: number; durations: number[] };
}

/** 登记驱动时允许省略时钟原点（默认 0）。 */
export interface DriverDocumentInput {
  id: string;
  grid: { x: number[]; y: number[] };
  clock: { origin?: number; durations: number[] };
}

export interface LinkSpec {
  key: string;
  from: string;
  to: string;
  contact: Contact;
  time: Interval;
  coverage?: Coverage;
  maxEdges: number;
}

export interface LinkDocument extends Omit<LinkSpec, 'contact' | 'time' | 'coverage'> {
  contact: Contact;
  time: Interval;
  coverage?: Coverage;
}

export interface DispatchItemInput { cell: number; mass: Float64Array | readonly number[] }
export interface DispatchInput {
  id: string;
  link: string;
  step?: number;
  interval?: Interval;
  arrival?: Interval;
  items: DispatchItemInput[];
  sourceDigest?: string;
}

export interface CrossSpec {
  memory: number;
  domains: DomainSpec[];
  links: LinkSpec[];
  dispatches: DispatchInput[];
}

function readDomain(raw: unknown): DomainSpec {
  const d = object(raw, ['id', 'grid', 'clock'], ['laterDriver']);
  const id = text(d.id, '域编号');
  const grid = object(d.grid, ['x', 'y']);
  const mesh = new Mesh(grid.x, grid.y);
  const clock = makeClock(d.clock);
  return {
    id, mesh, clock,
    document: { id, grid: { x: [...mesh.x], y: [...mesh.y] },
      clock: { origin: clock.origin, durations: [...clock.durations] } },
  };
}

function readLink(raw: unknown): LinkSpec {
  const d = object(raw, ['key', 'from', 'to', 'contact', 'time'], ['coverage', 'maxEdges']);
  const key = text(d.key, '交接边编号');
  const from = text(d.from, '发送域编号');
  const to = text(d.to, '接收域编号');
  need(from !== to, '交接边两端必须是不同计算域');
  const c = contact(d.contact);
  const t = list(d.time, '允许交换时间', 2, 2, v => number(v, '交换时间区间', -1e9, 1e9));
  need(t[1] > t[0], '允许交换时间须为正长度半开区间');
  const coverage = readCoverage(d.coverage);
  need(clipContact(c, coverage) !== null, '覆盖范围与相接边没有交集');
  const maxEdges = number(d.maxEdges ?? 2_000_000, '稀疏对齐边数预算', 1, 20_000_000);
  need(Number.isSafeInteger(maxEdges), '稀疏对齐边数预算须为整数');
  return { key, from, to, contact: c, time: [t[0], t[1]], coverage, maxEdges: maxEdges as number };
}

function readDispatch(raw: unknown, domains: Map<string, DomainSpec>, links: Map<string, LinkSpec>): DispatchInput {
  const d = object(raw, ['id', 'link', 'items'], ['step', 'interval', 'arrival', 'sourceDigest']);
  const id = text(d.id, '交接编号');
  const linkKey = text(d.link, '交接边编号');
  const link = links.get(linkKey);
  need(link !== undefined, '交接引用了未登记的边 ' + linkKey);
  const sender = domains.get(link.from)!;
  let interval: Interval | undefined;
  let stepNumber: number | undefined;
  if (d.step !== undefined) {
    need(d.interval === undefined, 'step 与 interval 只能给一个');
    stepNumber = integer(d.step, '发送步号', 0, sender.clock.steps - 1);
    interval = sender.clock.interval(stepNumber);
  } else if (d.interval !== undefined) {
    const t = list(d.interval, '出流时间区间', 2, 2, v => number(v, '出流时间', -1e9, 1e9));
    need(t[1] > t[0], '出流时间区间须有正长度');
    interval = [t[0], t[1]];
  }
  let arrival: Interval | undefined;
  if (d.arrival !== undefined) {
    const t = list(d.arrival, '到达时间区间', 2, 2, v => number(v, '到达时间', -1e9, 1e9));
    need(t[1] > t[0], '到达时间区间须有正长度');
    arrival = [t[0], t[1]];
  }
  const items = list(d.items, '边界出流项', 1, 40000, (v, index) => {
    const it = object(v, ['cell', 'mass']);
    const cell = number(it.cell, '发送格编号', 0, sender.mesh.size - 1);
    need(Number.isInteger(cell), '发送格编号须为整数');
    const mass = vector(it.mass, '三相态水量', PHASES, 0, 1e12);
    need(totalMass(mass) > 0, '第 ' + index + ' 项出流水量必须为正');
    return { cell: cell as number, mass };
  });
  const sourceDigest = d.sourceDigest === undefined ? undefined : text(d.sourceDigest, '发送输入指纹');
  // step 与 interval 互斥：step 的区间由算子按已登记发送时钟解析，
  // 此处只在校验阶段解析，回传规程时保留原始的二选一形状。
  return { id, link: linkKey, step: stepNumber,
    interval: stepNumber === undefined ? interval : undefined, arrival, items, sourceDigest };
}

export function totalMass(mass: ArrayLike<number>): number {
  let sum = 0;
  for (let i = 0; i < mass.length; i++) sum += mass[i];
  return sum;
}

/** 解析完整跨区规程；几何与时钟在此完成校验。 */
export function readCrossSpec(raw: unknown): CrossSpec {
  const d = object(raw, ['domains', 'links', 'dispatches'], ['memory', 'label', 'stations']);
  const memoryRaw = d.memory ?? 64 * 1024 ** 2;
  const memory = number(memoryRaw, '数值数组预算', 1024, 2 ** 31);
  need(Number.isSafeInteger(memory), '数值数组预算须为整数');
  const domains = list(d.domains, '计算域', 2, 12, readDomain);
  const domainMap = new Map(domains.map(x => [x.id, x]));
  need(domainMap.size === domains.length, '计算域编号重复');
  const links = list(d.links, '相接边', 1, 60, readLink);
  const linkMap = new Map(links.map(x => [x.key, x]));
  need(linkMap.size === links.length, '相接边编号重复');
  for (const link of links) {
    need(domainMap.has(link.from) && domainMap.has(link.to), '边 ' + link.key + ' 引用了未登记的域');
  }
  const dispatches = list(d.dispatches, '边界出流', 0, 5000,
    v => readDispatch(v, domainMap, linkMap));
  const ids = new Set(dispatches.map(x => x.id));
  need(ids.size === dispatches.length, '交接编号重复');
  return { memory: memory as number, domains, links, dispatches };
}

/** 把矩形测区与网格的面积交集口径复用为接收覆盖核查（供站点适配）。 */
export function supportCoverage(mesh: Mesh, region: Rect): number {
  let seen = 0;
  for (const { intersection } of mesh.overlap(region)) seen += intersection;
  return Math.min(1, seen / ((region.x1 - region.x0) * (region.y1 - region.y0)));
}

export { PHASES };
