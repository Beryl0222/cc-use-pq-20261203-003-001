import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {forecast} from '../src/forecast/run.js';
import {scenario} from '../src/forecast/input.js';
import {synthetic} from '../src/forecast/sample.js';
import {balance,compare} from '../src/forecast/quality.js';
import {direction} from '../src/forecast/sensitivity.js';
import {transposeIdentity} from '../src/forecast/identity.js';
import {readRules} from '../src/fit/calibrate.js';
import {continueFit,persistFit,resumeFrom} from '../src/storage/training.js';
import {saveRun,reproduce} from '../src/storage/runs.js';
import {attributable,readAttribution} from '../src/sensors/localization.js';
import {crossDemoDocument,eastLaterDriver} from '../src/cross/demo.js';
import {readCrossSpec} from '../src/cross/contract.js';
import {createBookFromSpec} from '../src/cross/book.js';
import {saveCross,replayCrossFile,readCross} from '../src/cross/artifact.js';
import {backpropagateFromStations} from '../src/cross/adjoint.js';

const task=scenario(synthetic(7,5,12));
const initial=forecast({...task,options:{...task.options,strategy:'full'}});
const checkpoint=forecast({...task,options:{...task.options,strategy:'checkpoint'}});
assert.ok(balance(initial).valid);
assert.deepEqual(checkpoint.match.readings.map(v=>v.state),
  ['scored','scored','scored','scored','unobserved','outside']);
assert.ok(checkpoint.budget.peak<initial.budget.peak);
const tight=forecast({...task,options:{...task.options,memory:checkpoint.budget.peak}});
assert.equal(tight.budget.strategy,'checkpoint');
assert.deepEqual(tight.field,initial.field);
assert.deepEqual(tight.gradients,initial.gradients);
assert.deepEqual(tight.ledger,initial.ledger);
const drift=direction(task,{field:'surface',step:2,index:5},1e-5,{});
assert.ok(drift.absoluteError<1e-5);
const check=transposeIdentity(task,{controls:{freeze:1,warm:.1,moisture:-2}},{});
assert.ok(check.relativeError<1e-11);
const source=attributable(task,readAttribution({region:[0,0,3,3],phase:'ice'},task));
assert.ok(source.consistent);
assert.ok(source.entries[0].regionMass>0);
const pad=await mkdtemp(join(tmpdir(),'winter-accept-'));
try {
  const storage=join(pad,'original.json');
  const digest=await saveRun(storage,task,forecast(task));
  const read=await reproduce(storage);
  assert.ok(read.consistent&&read.digest===digest);
  const rules=readRules({rounds:2});
  const first=continueFit(task,rules);
  const progress=join(pad,'calibration.json');
  await persistFit(progress,first);
  const second=continueFit(task,rules,await resumeFrom(progress,task,rules));
  assert.ok(second.stages[1].loss<first.stages[0].loss);
  const comparison=compare(task,second.stages[1].controls);
  assert.ok(comparison.after<comparison.before);
  assert.ok(comparison.baselineBalance.valid&&comparison.testBalance.valid);

  // 跨区算子：两侧异网格/异时钟的三相态交接、待核追查、幂等、新驱动复算与梯度回传。
  const crossBook=createBookFromSpec(readCrossSpec(crossDemoDocument()));
  const crossSystem=crossBook.systemLedger();
  assert.ok(crossSystem.valid);
  assert.equal(crossSystem.dispatched,28);
  assert.equal(crossSystem.delivered,20);
  assert.equal(crossSystem.staged,8);
  assert.equal(crossBook.ingestDispatch({id:'we-001',link:'pass-we',step:0,
    items:[{cell:2,mass:[10,4,0]}]}).duplicate,true);
  const crossArtifact=join(pad,'cross-handover.json');
  const crossDigest=await saveCross(crossArtifact,crossBook);
  const crossReplay=await replayCrossFile(crossArtifact);
  assert.ok(crossReplay.consistent&&crossReplay.digest===crossDigest);
  const restoredCross=await readCross(crossArtifact);
  assert.ok(restoredCross.book.systemLedger().valid);
  assert.ok(restoredCross.book.staged().some(r=>r.reason==='no-receiver-window'));
  crossBook.registerDriver('east',eastLaterDriver());
  const realigned=crossBook.realignDomain('east');
  assert.equal(realigned.length,1);
  assert.ok(crossBook.replay().consistent);
  const crossGrad=backpropagateFromStations(crossBook,realigned[0]!.id,'east',
    {stations:crossDemoDocument().stations,residuals:[1.25]});
  assert.ok(crossGrad.innerProductError<1e-10);

  console.log(JSON.stringify({mass:'conserved',stations:tight.match.scored,
    budget:tight.budget.peak,gradient:'matched',source:'reconstructed',
    calibration:comparison.after,steps:second.stages[1].steps.length,artifact:'replayed',
    cross:{dispatched:crossSystem.dispatched,delivered:crossSystem.delivered,pending:crossSystem.staged,
      replayed:crossReplay.consistent,realigned:realigned[0]!.id,
      adjointError:crossGrad.innerProductError}}));
} finally {
  await rm(pad,{recursive:true,force:true});
}
