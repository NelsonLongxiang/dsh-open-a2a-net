export interface Words {
    readonly text: string;
    readonly cut?: true;
}
/** At most `most` characters of it. */
export declare const words: (text: string, most: number, cut?: boolean) => Words;
export type Answer = Words & {
    readonly at: number;
};
export declare const answerOf: (text: string, at: number, cut?: boolean) => Answer;
/** As read back from a file: one that is no time, or no answer, is left out. */
export declare const timeIn: <K extends string>(name: K, value: unknown) => { readonly [P in K]?: number; };
export declare const answerIn: (value: unknown) => {
    readonly answer?: Answer;
};
