/**
 * The headers that refuse framing, for the dialog and for every other sign-in response. A framed
 * dialog is the clickjacking shape: the Approve button under someone else's decoy. Lax cookies not
 * being stored in a cross-site frame happens to stop it today, and that is a property of the
 * cookie rather than of the page.
 */
export const NO_FRAMING_HEADERS = {
	'Content-Security-Policy': "frame-ancestors 'none'",
	'X-Frame-Options': 'DENY',
} as const
