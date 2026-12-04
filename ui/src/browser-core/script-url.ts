interface ScriptURLPolicy {
  createScriptURL(value: string): unknown;
}

// Vite can reload this module while the document still owns the named policy.
const policyKey = Symbol.for('gipny.scriptURLPolicy');
type ScriptWindow = Window & {
  trustedTypes?: { createPolicy(name: string, rules: { createScriptURL(value: string): string }): ScriptURLPolicy };
  [policyKey]?: ScriptURLPolicy;
};

export function scriptURL(url: URL): URL | string {
  const page = window as ScriptWindow;
  if (!page.trustedTypes) return url;
  const policy = page[policyKey] ??= page.trustedTypes.createPolicy('gipny-script-urls', {
    createScriptURL(value: string) {
      const script = new URL(value);
      if (script.origin === 'null' || script.origin !== page.location.origin || script.protocol !== page.location.protocol) {
        throw new TypeError('Expected a same-origin script URL');
      }
      return script.href;
    },
  });
  // lib.dom types both worker sinks as string | URL. Keep the trusted object intact.
  return policy.createScriptURL(url.href) as string;
}
