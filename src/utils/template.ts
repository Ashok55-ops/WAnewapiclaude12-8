// ============================================================================
// Minimal {{variable}} substitution — deliberately not a full template engine
// (no eval, no logic/loops) to keep merchant-supplied templates safe to render.
// Unknown variables are left as-is rather than throwing, so a typo doesn't
// crash a send — but it does show up visibly to the merchant to catch.
// ============================================================================

export function renderTemplate(template: string, vars: Record<string, string | number>): string {
  return template.replace(/\{\{\s*(\w+)\s*\}\}/g, (match, key: string) => {
    if (Object.prototype.hasOwnProperty.call(vars, key)) {
      return String(vars[key]);
    }
    return match; // leave {{unknown_var}} visible instead of silently blanking it
  });
}
