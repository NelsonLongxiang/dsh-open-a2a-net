type ReturnIdentity = {
    taskId: string;
    resolvedAt?: number;
};
export declare function sameReceiptReturn(original: ReturnIdentity, current: ReturnIdentity | undefined): boolean;
export declare function missingReceiptReturn(): Error & {
    exitCode: number;
    code: string;
};
export {};
