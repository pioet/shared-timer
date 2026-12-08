import assert from 'node:assert/strict';
import { test } from 'node:test';
import { TimerCore, TIMER_STATUS } from '../web/static/js/timer-core.js';

function createClock(startPerf = 1000, startWall = 1733640000000) {
  let perf = startPerf;
  let wall = startWall;
  return {
    nowFn: () => perf,
    wallClockFn: () => wall,
    advance(ms) {
      perf += ms;
      wall += ms;
    },
  };
}

test('TimerCore: monotonic countdown, single-fire reminders, overtime alarm, and reset', () => {
  const clk = createClock();
  const timer = new TimerCore({
    id: 'test-1',
    name: 'Pitch',
    durationMs: 120_000, // 2m
    reminders: [60_000, 30_000],
    nowFn: clk.nowFn,
    wallClockFn: clk.wallClockFn,
  });

  const events = [];
  timer.on('start', (e) => events.push(['start', e.roundId]));
  timer.on('reminder', (e) => events.push(['reminder', e.thresholdMs, e.roundId]));
  timer.on('overtime', (e) => events.push(['overtime', e.roundId]));
  timer.on('stopAlarm', (e) => events.push(['stopAlarm', e.reason]));

  assert.equal(timer.status, TIMER_STATUS.READY);
  assert.equal(timer.getRemainingMs(), 120_000);

  // Start
  timer.start();
  assert.equal(timer.status, TIMER_STATUS.RUNNING);
  assert.deepEqual(events, [['start', 1]]);

  // Advance 59s -> still normal phase, no reminders
  clk.advance(59_000);
  timer.tick();
  assert.equal(timer.getRemainingMs(), 61_000);
  assert.equal(timer.getPhase(), 'normal');
  assert.equal(events.length, 1);

  // Advance 1s -> hits 60s reminder once
  clk.advance(1_000);
  timer.tick();
  timer.tick(); // duplicate tick must NOT re-trigger
  assert.equal(timer.getPhase(), 'warning');
  assert.deepEqual(events, [
    ['start', 1],
    ['reminder', 60_000, 1],
  ]);

  // Pause & resume should NOT re-trigger start or reminder
  timer.pause();
  assert.equal(timer.status, TIMER_STATUS.PAUSED);
  clk.advance(50_000); // paused time must not count
  timer.tick();
  assert.equal(timer.getRemainingMs(), 60_000);

  timer.resume();
  assert.equal(timer.status, TIMER_STATUS.RUNNING);
  clk.advance(30_000);
  timer.tick();
  assert.deepEqual(events, [
    ['start', 1],
    ['reminder', 60_000, 1],
    ['reminder', 30_000, 1],
  ]);

  // Hit overtime
  clk.advance(35_000);
  timer.tick();
  timer.tick(); // must not re-trigger overtime
  assert.equal(timer.status, TIMER_STATUS.OVERTIME);
  assert.equal(timer.getRemainingMs(), -5_000);
  assert.equal(timer.isAlarmActive(), true);
  assert.deepEqual(events, [
    ['start', 1],
    ['reminder', 60_000, 1],
    ['reminder', 30_000, 1],
    ['overtime', 1],
  ]);

  // Reset increments roundId, stops alarm, and allows reminders to fire again in round 2
  timer.reset();
  assert.equal(timer.status, TIMER_STATUS.READY);
  assert.equal(timer.roundId, 2);
  assert.equal(timer.isAlarmActive(), false);
  assert.deepEqual(events[events.length - 1], ['stopAlarm', 'reset']);
});

test('TimerCore: background throttling jump skips stale reminders when jumping straight to overtime', () => {
  const clk = createClock();
  const timer = new TimerCore({
    id: 'bg-1',
    durationMs: 60_000,
    reminders: [30_000, 10_000],
    nowFn: clk.nowFn,
    wallClockFn: clk.wallClockFn,
  });

  let reminderCount = 0;
  let overtimeCount = 0;
  timer.on('reminder', () => reminderCount++);
  timer.on('overtime', () => overtimeCount++);

  timer.start();
  // Simulate 90s browser tab throttle with no intermediate ticks
  clk.advance(90_000);
  timer.tick();

  assert.equal(timer.status, TIMER_STATUS.OVERTIME);
  assert.equal(timer.getRemainingMs(), -30_000);
  assert.equal(reminderCount, 0);
  assert.equal(overtimeCount, 1);
});

test('TimerCore: localStorage persistence and hydration resumes accurately after reload', () => {
  const clk = createClock();
  const t1 = new TimerCore({
    id: 'persist-1',
    name: 'Persisted',
    durationMs: 300_000,
    reminders: [60_000],
    nowFn: clk.nowFn,
    wallClockFn: clk.wallClockFn,
  });
  t1.start();
  clk.advance(10_000);
  const persisted = t1.toPersistedState();

  // Simulate 15s passing while page was reloading
  clk.advance(15_000);
  const t2 = new TimerCore({
    id: 'persist-1',
    nowFn: clk.nowFn,
    wallClockFn: clk.wallClockFn,
  });
  t2.hydrate(persisted);

  assert.equal(t2.status, TIMER_STATUS.RUNNING);
  assert.equal(t2.name, 'Persisted');
  assert.equal(t2.getRemainingMs(), 275_000);
});

test('TimerCore: duration and reminders can only be modified in READY state', () => {
  const clk = createClock();
  const timer = new TimerCore({
    id: 'cfg-1',
    durationMs: 300_000,
    reminders: [60_000],
    nowFn: clk.nowFn,
    wallClockFn: clk.wallClockFn,
  });

  // Editable in READY
  assert.equal(timer.configure({ durationMs: 180_000, reminders: [30_000] }), true);
  assert.equal(timer.durationMs, 180_000);
  assert.deepEqual(timer.reminders, [30_000]);

  // Locked while RUNNING
  timer.start();
  assert.equal(timer.configure({ durationMs: 600_000, reminders: [120_000] }), false);
  assert.equal(timer.durationMs, 180_000);
  assert.deepEqual(timer.reminders, [30_000]);

  // Editable again after RESET
  timer.reset();
  assert.equal(timer.configure({ durationMs: 600_000, reminders: [120_000] }), true);
  assert.equal(timer.durationMs, 600_000);
  assert.deepEqual(timer.reminders, [120_000]);
});
