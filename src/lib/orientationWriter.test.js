import { describe, it, expect, vi, afterEach } from "vitest";
import { makeOrientationWriter } from "./orientationWriter";

// A `put` whose requests settle only when the test says so.
function controlledPut() {
  const calls = [];
  const put = vi.fn((items) => {
    let resolve, reject;
    const promise = new Promise((res, rej) => {
      resolve = res;
      reject = rej;
    });
    calls.push({ items, resolve, reject });
    return promise;
  });
  return { put, calls };
}

// Let queued promise callbacks run.
const flush = () => new Promise((r) => setTimeout(r, 0));

afterEach(() => vi.restoreAllMocks());

describe("makeOrientationWriter", () => {
  it("sends one item through to put once", async () => {
    const { put, calls } = controlledPut();
    const writer = makeOrientationWriter(put);
    writer.write([{ topicId: "t1", inverted: true }]);
    expect(put).toHaveBeenCalledTimes(1);
    expect(calls[0].items).toEqual([{ topicId: "t1", inverted: true }]);
    calls[0].resolve();
    await flush();
    expect(put).toHaveBeenCalledTimes(1);
  });

  it("holds a second write of a topic until the first settles, then sends the second value", async () => {
    const { put, calls } = controlledPut();
    const writer = makeOrientationWriter(put);
    writer.write([{ topicId: "t1", inverted: true }]);
    writer.write([{ topicId: "t1", inverted: false }]);
    expect(put).toHaveBeenCalledTimes(1);
    calls[0].resolve();
    await flush();
    expect(put).toHaveBeenCalledTimes(2);
    expect(calls[0].items).toEqual([{ topicId: "t1", inverted: true }]);
    expect(calls[1].items).toEqual([{ topicId: "t1", inverted: false }]);
    calls[1].resolve();
    await flush();
  });

  it("collapses three rapid writes of one topic to one follow-up carrying the last value", async () => {
    const { put, calls } = controlledPut();
    const writer = makeOrientationWriter(put);
    writer.write([{ topicId: "t1", inverted: true }]);
    writer.write([{ topicId: "t1", inverted: false }]);
    writer.write([{ topicId: "t1", inverted: true }]);
    calls[0].resolve();
    await flush();
    expect(put).toHaveBeenCalledTimes(2);
    expect(calls[0].items).toEqual([{ topicId: "t1", inverted: true }]);
    expect(calls[1].items).toEqual([{ topicId: "t1", inverted: true }]);
    calls[1].resolve();
    await flush();
    expect(put).toHaveBeenCalledTimes(2);
  });

  it("does not hold up writes of other topics while one is in flight", async () => {
    const { put, calls } = controlledPut();
    const writer = makeOrientationWriter(put);
    writer.write([{ topicId: "a", inverted: true }]);
    writer.write([{ topicId: "b", inverted: true }]);
    expect(put).toHaveBeenCalledTimes(2);
    expect(calls[1].items).toEqual([{ topicId: "b", inverted: true }]);
    // A mixed write sends the free topic now and holds only the busy one.
    writer.write([
      { topicId: "a", inverted: false },
      { topicId: "c", inverted: true },
    ]);
    expect(put).toHaveBeenCalledTimes(3);
    expect(calls[2].items).toEqual([{ topicId: "c", inverted: true }]);
    calls[0].resolve();
    await flush();
    expect(put).toHaveBeenCalledTimes(4);
    expect(calls[3].items).toEqual([{ topicId: "a", inverted: false }]);
    calls[1].resolve();
    calls[2].resolve();
    calls[3].resolve();
    await flush();
  });

  it("chunks 150 items into 100 and 50", () => {
    const { put, calls } = controlledPut();
    const writer = makeOrientationWriter(put);
    const items = Array.from({ length: 150 }, (_, i) => ({
      topicId: `t${i}`,
      inverted: i % 2 === 0,
    }));
    writer.write(items);
    expect(put).toHaveBeenCalledTimes(2);
    expect(calls[0].items).toHaveLength(100);
    expect(calls[1].items).toHaveLength(50);
    expect([...calls[0].items, ...calls[1].items]).toEqual(items);
  });

  it("drops what it was holding when the compass changes owner", async () => {
    // The writer is the one piece of the orientation path with no idea whose
    // compass it is writing. A flip held behind an in-flight request belongs to
    // the account that made it; if sign-out does not drop it, it goes out after
    // the session has ended — the same class as a read landing after sign-out.
    const { put, calls } = controlledPut();
    const writer = makeOrientationWriter(put);
    writer.write([{ topicId: "t1", inverted: true }]);
    writer.write([{ topicId: "t1", inverted: false }]); // held behind the first
    expect(put).toHaveBeenCalledTimes(1);

    writer.reset(); // sign-out, account switch, or a cleared compass

    calls[0].resolve();
    await flush();
    expect(put).toHaveBeenCalledTimes(1);

    // And the topic is free again, so the next owner's first flip goes straight
    // out rather than queueing behind a request nobody is waiting for.
    writer.write([{ topicId: "t1", inverted: true }]);
    expect(put).toHaveBeenCalledTimes(2);
    expect(calls[1].items).toEqual([{ topicId: "t1", inverted: true }]);
    calls[1].resolve();
    await flush();
  });

  it("swallows a rejected put, warns, and frees the topic for later writes", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { put, calls } = controlledPut();
    const writer = makeOrientationWriter(put);
    expect(() => writer.write([{ topicId: "t1", inverted: true }])).not.toThrow();
    calls[0].reject(new Error("network down"));
    await flush();
    expect(warn).toHaveBeenCalledTimes(1);
    writer.write([{ topicId: "t1", inverted: false }]);
    expect(put).toHaveBeenCalledTimes(2);
    expect(calls[1].items).toEqual([{ topicId: "t1", inverted: false }]);
    calls[1].resolve();
    await flush();
  });
});
