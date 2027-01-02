/**
 * A map by session id that is kept in a file: a host that is started again goes on with it.
 * @module @nelsonlongxiang/dsh-open-a2a-net/session-file
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
export class SessionFile extends Map {
    options;
    /** Whether the file has what the map has, as far as the last change to it goes. */
    kept = true;
    constructor(options) {
        super();
        this.options = options;
        try {
            const { path, read = value => value } = options;
            for (const [id, raw] of Object.entries(JSON.parse(readFileSync(path, 'utf8')))) {
                const value = read(raw);
                if (value !== undefined)
                    super.set(id, value);
            }
        }
        catch (error) {
            if (error.code !== 'ENOENT')
                options.warn(`a2a: ${options.what} could not be read: ${error instanceof SyntaxError ? 'the file holds no JSON' : String(error)}`);
        }
    }
    set(id, value) {
        super.set(id, value);
        this.save();
        return this;
    }
    delete(id) {
        const had = super.delete(id);
        if (had)
            this.save();
        return had;
    }
    /** Everything in it at once, and written once. */
    replace(entries) {
        const all = [...entries];
        super.clear();
        for (const [id, value] of all)
            super.set(id, value);
        this.save();
    }
    save() {
        const { path, what, warn, write = value => value } = this.options;
        const temporary = `${path}.tmp-${String(process.pid)}`;
        try {
            mkdirSync(dirname(path), { recursive: true });
            writeFileSync(temporary, JSON.stringify(Object.fromEntries([...this].map(([id, value]) => [id, write(value)]))), { mode: 0o600 });
            renameSync(temporary, path);
            this.kept = true;
        }
        catch (error) {
            this.kept = false;
            warn(`a2a: ${what} could not be written: ${String(error)}`);
        }
    }
}
