// The site address carriers are given (booking page and emails). A Super user can change it under Carrier booking links.
const SITE_ADDRESS = '33 Bilston Dr, Barnawartha North VIC 3691';

export const siteAddress = (lists: Record<string, unknown> | null) => (typeof lists?.siteAddress === 'string' && lists.siteAddress.trim()) || SITE_ADDRESS;
export const mapsLink = (address: string) => 'https://www.google.com/maps/search/?api=1&query=' + encodeURIComponent(address);
