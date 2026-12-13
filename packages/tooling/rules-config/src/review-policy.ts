/** Client-selected capabilities. Absence selects ordinary grouped review and author fixes. */
export class ReviewPolicy {
    reviewerPool?: 'ux';
    reviewerAssignment?: 'dedicated';
    repairAcceptance?: 'independent';
}
