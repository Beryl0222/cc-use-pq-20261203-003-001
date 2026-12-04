/** 跨区交接制品的原子封存、指纹校验与从规程重算。 */
import { parseFile, pack, unpack, writeFile } from '../storage/files.js';
import { CrossRegionBook, type CrossArtifactBody } from './book.js';

export const CROSS_KIND = 'winter-cross-handover';

export function crossBundle(book: CrossRegionBook) {
  const body = book.snapshot();
  return pack(CROSS_KIND, body);
}

export async function saveCross(path: string, book: CrossRegionBook): Promise<string> {
  const bundle = crossBundle(book);
  await writeFile(path, bundle);
  return bundle.digest;
}

export async function readCross(path: string): Promise<{ book: CrossRegionBook; digest: string; body: CrossArtifactBody }> {
  const found = unpack(await parseFile(path), CROSS_KIND);
  const body = found.body as CrossArtifactBody;
  const book = CrossRegionBook.fromArtifact(body);
  return { book, digest: found.digest, body };
}

/** 读取制品并独立重算全部交割，返回与运行时 replay 相同的核对结论。 */
export async function replayCrossFile(path: string) {
  const { book, digest } = await readCross(path);
  const replay = book.replay();
  const ledger = book.ledger();
  const system = book.systemLedger();
  return { digest, consistent: replay.consistent, differences: replay.differences,
    ledger, system, budget: book.budgetReport() };
}
