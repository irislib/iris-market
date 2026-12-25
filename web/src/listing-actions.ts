/** A draft enquiry, never a payment, order or automatic message. The conversation itself carries which listing it is about. */
export function listingEnquiry(listing) {
  const buying=listing.side==='request';
  return {label:buying?'Respond':'Buy',draft:`${buying?'I can help with':'I’d like to buy'} “${listing.title}”.`};
}
