// Static methodology and limitations text. Keep it accurate to what the code does.

export function renderMethodology(): string {
  return `<section id="methodology" aria-labelledby="h-methodology">
<h2 id="h-methodology">Methodology and limitations</h2>
<h3>How scores are made</h3>
<ul>
<li>Every check ends as pass, fail, skipped or error. A skipped check never counts as a pass. It is left out of the scores and counted separately. An error scores 0.</li>
<li>Deterministic checks (string, regex, schema, retrieval, trace and similar rules) and judged checks (an LLM applies a rubric) are reported separately. The overall score is the weighted mean of all checks that ran.</li>
<li>A run passes when the overall score meets the threshold and no failure reason applies, for example a required judge that was skipped.</li>
</ul>
<h3>Trusting a judge</h3>
<ul>
<li>A judge is only as good as its calibration. Calibration compares the judge with held-out human pass and fail labels and reports the true positive rate (TPR) and true negative rate (TNR) on the test split, plus accuracy and Cohen's kappa.</li>
<li>The corrected pass rate uses the Rogan-Gladen estimator, (observed + TNR - 1) / (TPR + TNR - 1), clipped to 0 to 1. TPR and TNR come from the test split only. Its interval is a percentile bootstrap: each resample draws the test items again within each human label, so the split keeps its numbers of passes and fails, and draws the unlabelled verdicts again. When the test TPR or TNR is exactly 0 or 1, every resample gives the same rate, so the interval leaves out that uncertainty and is too narrow; the calibration warnings say so. If TPR + TNR is close to 1 the judge is close to guessing and the correction is unstable.</li>
<li>Calibration holds for the rubric text, the judge and the kind of output it was measured on. A new rubric or a different judge needs a new calibration. This report shows calibration only when calibration files were supplied.</li>
</ul>
<h3>Reliability over repeated attempts</h3>
<ul>
<li>With repeat set, each case runs several times. An attempt passes when every non-skipped check in it passed. An attempt where no check ran (for example a judge-only case with no judge) is not scored and is left out of every rate.</li>
<li>pass@k is the chance that at least one of k attempts passes. It suits tasks where one success is enough. pass^k is the chance that all k attempts pass. It suits agents that must work every time. pass^k falls quickly as k grows.</li>
<li>The suite figures use k, the smallest number of scored attempts of any case. A case that ran more times gets pass@k and pass^k from the unbiased estimators over all its attempts. The per-case table shows pass@n and pass^n, where n is that case's own number of scored attempts.</li>
<li>The suite pass rate pools every scored attempt. Its main 95% interval resamples whole cases, because attempts of one case tend to pass or fail together. It is an interval for the pass rate on cases like these, drawn the same way; it is widened where needed to cover the Wilson interval on all attempts. That Wilson interval, also shown, treats every attempt as independent, so it describes only these cases and is too narrow for cases like these. With fewer than about 10 cases even this interval can be too narrow.</li>
<li>Per-case pass rates carry Wilson 95% intervals. Small samples give wide intervals: 5 attempts cannot separate an 80% agent from a 95% one. Read the interval, not only the point value.</li>
<li>Attempts run one after another. They are not independent draws from a fixed distribution if the agent keeps state between runs.</li>
</ul>
<h3>Cost, traces and retrieval</h3>
<ul>
<li>Costs are estimates from a hand-maintained price table, not a bill. A model missing from the table has no price, and the cost then shows as not priced.</li>
<li>Trajectory checks (tool calls, order, budgets, loops) are secondary to outcome checks. A different path to a correct result is not necessarily a fault.</li>
<li>Retrieval metrics (recall@k, MRR, nDCG@k) use binary relevance and exact id matching.</li>
</ul>
<h3>What this report does not show</h3>
<ul>
<li>It does not show whether the cases represent real use, whether the checks cover the failures that matter, or whether the labels are right. Error analysis on real outputs is the way to find that out.</li>
<li>It does not show results for a different model, prompt, seed or date. It describes one run.</li>
<li>Outputs longer than 20,000 characters are truncated here. The full text is in results.json.</li>
</ul>
<h3>Further reading</h3>
<p>Hamel Husain and Shreya Shankar, writing and courses on evals (error analysis first, judges validated against human labels). Anthropic, "Demystifying evals for AI agents" (outcome checks before path checks, pass^k for reliability).</p>
</section>`;
}
