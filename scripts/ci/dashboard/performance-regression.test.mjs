import assert from 'node:assert/strict';
import test from 'node:test';
import { compareObservedPerformance } from './performance-regression.mjs';

function revision(n, seconds, at, {cache='false', status='success', attempt=1} = {}) {
  const id = n * 10;
  const run = {
    id, status:'completed', conclusion:status, attempt,
    createdAt:new Date(Date.UTC(2026,11,1,0,at)).toISOString(),
    chain:{verified:true}, timing:{certificationSeconds:seconds},
    jobs:[{name:'unit-architecture',conclusion:'success',runnerLabels:['ubuntu-24.04'],
      steps:[{name:'SwiftPM compilation cache hit=' + cache}]}],
  };
  return {number:n, sha:String(n).padStart(40,'0'), complete:true,
    sampleTruncated:false, verifyId:id, runs:[run]};
}

test('three matched successful observations yield an advisory slowdown candidate only', () => {
  const prior=[revision(1,100,1),revision(2,110,2),revision(3,120,3)];
  const result=compareObservedPerformance(revision(4,165,4),prior);
  assert.equal(result.status,'SLOWDOWN_CANDIDATE');
  assert.equal(result.benchmarkSeconds,110);
  assert.equal(result.candidateCount,3);
  assert.equal(result.strictlyComparable,false);
});

test('different cache state, failed run, and absent runner labels block comparison', () => {
  const prior=[revision(1,100,1),revision(2,110,2),revision(3,120,3,{cache:'true'}),
    revision(5,80,0,{status:'failure'})];
  assert.equal(compareObservedPerformance(revision(4,165,4),prior).status,'INSUFFICIENT_HISTORY');
  const unknown=revision(4,165,4);
  unknown.runs[0].jobs[0].runnerLabels=[];
  assert.equal(compareObservedPerformance(unknown,prior).status,'NOT_COMPARABLE');
});

test('single samples, reused attempts and high queue cannot turn into a CI performance gate', () => {
  assert.equal(compareObservedPerformance(revision(4,300,4),[revision(1,100,1)]).strictlyComparable,false);
  const rerun=revision(4,300,4,{attempt:2});
  assert.equal(compareObservedPerformance(rerun,[revision(1,100,1)]).status,'NOT_COMPARABLE');
});

test('comparison refuses a non-array history or a minimum below the statistical floor', () => {
  for (const history of [null, undefined, {}, 'history'])
    assert.throws(() => compareObservedPerformance({}, history), error => error.message === 'Invalid comparison parameters');
  for (const minimum of [2, 0, -1, 3.5, '3', Number.NaN])
    assert.throws(() => compareObservedPerformance({}, [], { minimum }), error => error.message === 'Invalid comparison parameters');
});
