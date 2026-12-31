const outcomes = {
  HELD_FOR_FRONTEND: 'Verified, publication still closed for',
  UPDATED: 'Updated',
  REPAIRED: 'Repaired host state for',
  VERIFIED: 'Verified already active',
};
export const outcomeMessage = ({ outcome, image }) => `${outcomes[outcome]} image ${image}.`;
