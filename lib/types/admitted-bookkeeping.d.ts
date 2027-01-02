export declare const ADMITTED_BOOKKEEPING_NOTE = "\u5DF2\u9001\u8FBE\u3001\u63A5\u6536\u65B9\u8BB0\u8D26\u5931\u8D25\uFF0C\u8BF7\u5BF9\u8D26\uFF0C\u4E0D\u8981\u91CD\u6D3E\u3002Delivered, but receiver bookkeeping failed; reconcile the original task, do not redispatch.";
export declare class AdmittedBookkeepingError extends Error {
    readonly code: string;
    constructor(error: unknown);
}
