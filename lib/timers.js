/** Call `callback` once after `ms`. What comes back calls it off. */
export function onceAfter(ctx, callback, ms) {
    const off = ctx.effect(() => {
        const timer = setTimeout(() => { off(); callback(); }, ms);
        return () => { clearTimeout(timer); };
    }, 'a2a: once after');
    return () => { off(); };
}
/** Call `callback` every `ms`, until what comes back is called. */
export function repeatEvery(ctx, callback, ms) {
    const off = ctx.effect(() => {
        const timer = setInterval(callback, ms);
        return () => { clearInterval(timer); };
    }, 'a2a: repeat every');
    return () => { off(); };
}
