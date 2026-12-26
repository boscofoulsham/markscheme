// An invented job runner. `log` collects what happens, in order.
/* global setTimeout */
export async function run(log) {
  log.push("A");
  const later = new Promise((resolve) => {
    setTimeout(() => {
      log.push("B");
      resolve();
    }, 0);
  });
  Promise.resolve()
    .then(() => log.push("C"))
    .then(() => log.push("D"));
  const work = (async () => {
    log.push("E");
    await null;
    log.push("F");
  })();
  log.push("G");
  await work;
  log.push("H");
  await later;
  log.push("I");
}
