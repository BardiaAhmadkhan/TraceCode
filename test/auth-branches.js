// Independent truth table for straight-line and conditional fixture variants.
export function branchCases() {
  const rows = [];
  for (const language of ['ts', 'py'])
    for (const kind of ['token', 'password', 'log']) {
      const js = language === 'ts',
        rule = { token: 'predictable-token', password: 'password-digest', log: 'credential-log' }[kind];
      const risky = js
        ? {
            token: 'Math.random().toString(36)',
            password: 'c.createHash("sha256").update(password).digest("hex")',
            log: 'req.headers.authorization',
          }[kind]
        : {
            token: 'str(random.random())',
            password: 'hashlib.sha256(password.encode()).hexdigest()',
            log: 'req.headers.get("Authorization")',
          }[kind];
      const safe = js
        ? { token: 'c.randomUUID()', password: 'c.scryptSync(password,salt,32)', log: '"event"' }[kind]
        : {
            token: 'secrets.token_urlsafe(32)',
            password: 'derive_password(password,salt)',
            log: '"event"',
          }[kind];
      for (const truth of ['unknown', 'true', 'false'])
        for (const left of [false, true])
          for (const right of [false, true]) {
            const paths = truth === 'unknown' ? [left, right] : [truth === 'true' ? left : right];
            const confidence = paths.every(Boolean)
              ? 'confirmed'
              : paths.some(Boolean)
                ? 'review'
                : null;
            const fn = kind === 'password' ? (js ? 'hashPassword' : 'hash_password') : 'operation';
            const cond =
              truth === 'unknown' ? 'flag' : js ? truth : truth === 'true' ? 'True' : 'False';
            const a = left ? risky : safe,
              b = right ? risky : safe;
            const sink = js
              ? {
                  token: 'const resetToken=value;',
                  password: 'return value;',
                  log: 'console.info(value);',
                }[kind]
              : { token: 'reset_token=value', password: 'return value', log: 'logging.info(value)' }[
                  kind
                ];
            const source = js
              ? [
                  'import c from "node:crypto";',
                  'function ' + fn + '(req,password,salt,flag){',
                  'let value;',
                  'if(' + cond + '){value=' + a + ';}else{value=' + b + ';}',
                  sink,
                  '}',
                ].join('\n')
              : [
                  'import random, secrets, hashlib, logging',
                  'def ' + fn + '(req,password,salt,flag):',
                  '    if ' + cond + ':',
                  '        value=' + a,
                  '    else:',
                  '        value=' + b,
                  '    ' + sink,
                ].join('\n');
            rows.push([
              language + '/' + kind + '/' + truth + '/' + left + '/' + right,
              'security.' + language,
              source,
              confidence ? rule : null,
              confidence,
            ]);
          }
    }
  return rows;
}
