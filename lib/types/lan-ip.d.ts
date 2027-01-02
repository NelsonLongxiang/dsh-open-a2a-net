export interface IPv4InterfaceAddress {
    readonly family: string;
    readonly internal: boolean;
    readonly address: string;
}
/** RFC1918 > other external IPv4 > CGNAT (100.64/10); ties retain enumeration order. */
export declare function selectLanIPv4(interfaces: Readonly<Record<string, readonly IPv4InterfaceAddress[] | undefined>>): string;
