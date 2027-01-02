'use strict';
// Parses a .env file for the admin Heroku config importer. It never logs or returns values.
const KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const MAX_VARS = 200;
const MAX_VALUE_BYTES = 32 * 1024;

function unquote(raw, lineNo) {
        const value = raw.trim();
        if (!value) return '';
        const quote = value[0];
        if (quote !== '"' && quote !== "'") return value.replace(/\s+#.*$/, '').trim();
        if (value.length < 2 || value[value.length - 1] !== quote) throw new Error(`Line ${lineNo}: the quoted value is not closed.`);
        const body = value.slice(1, -1);
        if (quote === "'") return body;
        return body.replace(/\\n/g, '\n').replace(/\\r/g, '\r').replace(/\\t/g, '\t').replace(/\\"/g, '"').replace(/\\\\/g, '\\');
}

function parseEnv(text) {
        const vars = {};
        let count = 0;
        String(text == null ? '' : text).split(/\r?\n/).forEach((line, index) => {
                const lineNo = index + 1;
                let value = line.trim();
                if (!value || value.startsWith('#')) return;
                if (/^export\s+/i.test(value)) value = value.replace(/^export\s+/i, '').trim();
                const eq = value.indexOf('=');
                if (eq < 1) throw new Error(`Line ${lineNo}: use KEY=value.`);
                const key = value.slice(0, eq).trim();
                if (!KEY_RE.test(key) || ['__proto__', 'constructor', 'prototype'].includes(key)) throw new Error(`Line ${lineNo}: "${key}" is not a valid variable name.`);
                const parsed = unquote(value.slice(eq + 1), lineNo);
                if (Buffer.byteLength(parsed) > MAX_VALUE_BYTES) throw new Error(`Line ${lineNo}: the value for ${key} is too long.`);
                if (!(key in vars)) {
                        count++;
                        if (count > MAX_VARS) throw new Error(`The env file has more than ${MAX_VARS} variables.`);
                }
                vars[key] = parsed;
        });
        return vars;
}

export { parseEnv };
