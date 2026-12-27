// How a command that acts on the outside begins, for CLIs that can deny commands by their first words. A check may not
// push, publish or deploy. This stops the plain ones; src/verify/outside.ts reads the rest.

export const NOT_FROM_A_CHECK: readonly string[] = [
  "git push", "npm publish", "pnpm publish", "yarn publish", "yarn npm publish", "bun publish", "twine upload", "poetry publish", "uv publish",
  "cargo publish", "gem push", "docker push", "helm push", "helm install", "helm upgrade", "kubectl apply", "kubectl create", "kubectl delete",
  "terraform apply", "terraform destroy", "pulumi up", "fly deploy", "flyctl deploy", "vercel deploy", "vercel --prod", "netlify deploy",
  "wrangler deploy", "firebase deploy", "gh pr create", "gh pr merge", "gh release create", "gh workflow run", "ssh", "scp", "sendmail", "mail",
];
