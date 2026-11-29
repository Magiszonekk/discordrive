/**
 * Runs jobs one after another. A job that throws is reported and does not stop the ones after it: the
 * chain is never left rejected (the disk's setup is queued this way, and one failed setup must not make
 * every later one - the switch in the settings, a changed value - do nothing for the rest of the run).
 */
export function serialQueue(onError: (e: unknown) => void = () => {}): (job: () => Promise<void>) => Promise<void> {
  let tail: Promise<void> = Promise.resolve();
  return (job) => {
    const run = tail.then(job).catch(onError);
    tail = run;
    return run;
  };
}
