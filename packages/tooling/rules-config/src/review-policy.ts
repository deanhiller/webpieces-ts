/** Client-selected capabilities. Absence selects ordinary grouped review and author fixes. */
export class ReviewPolicy {
    reviewerAssignment?: 'dedicated';
    repairAcceptance?: 'independent';
}
