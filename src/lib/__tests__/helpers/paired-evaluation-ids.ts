/** 对照评测中的每份输入都执行两组，交替次序以平衡先后影响。 */
export function pairedEvaluationIds(cases: readonly { id: string }[], modes: readonly string[] = ["full"]) {
  return cases.flatMap((sample, caseIndex) => modes.flatMap((mode, modeIndex) => {
    const prefix = mode ? `${sample.id}/${mode}` : sample.id;
    const arms = (caseIndex + modeIndex) % 2 === 0 ? ["baseline", "candidate"] : ["candidate", "baseline"];
    return arms.map(arm => `${prefix}/${arm}`);
  }));
}
