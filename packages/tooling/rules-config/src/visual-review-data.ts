/** Explicit opt-in: metadata completeness is checked; pixels and approval remain reviewer judgments. */
export const VISUAL_CONTRACT = 'visual-v1';
export const VISUAL_SCOPE_FILE = 'visual-scope.json';
export const VISUAL_RESOLVED_FILE = 'visual-design-resolved.json';

export class VisualArtifact {
    path = '';
    sha256 = '';
}

export class VisualIssueSource extends VisualArtifact {
    url = '';
    capturedAt = '';
}

/** Every page/state/platform in the approved design, independently of the comparison inventory. */
export class VisualPage {
    id = '';
    platform: 'browser' | 'mobile' = 'browser';
    screen = '';
    state = '';
    theme = '';
    locale = '';
    width = 0;
    height = 0;
}

/** A source locator remains visible even when it is context rather than an approved mock. */
export class VisualReference {
    authority?: 'composition' | 'theme-controls';
    availability?: 'accessible' | 'inaccessible';
    sourcePath = '';
    id = '';
    locator = '';
    sha256 = '';
    approvalUrl = '';
    role: 'approved' | 'context' | 'proposal' | 'superseded' = 'context';
    reason = '';
    pageId = '';
}

export class VisualDecision {
    id = '';
    referenceIds: string[] = [];
    conflict = '';
    resolution = '';
    approvalUrl = '';
    attributes: string[] = [];
}

/** Authored before briefing, then frozen by the tool. Source is a captured live issue body, not a summary. */
export class VisualReviewScope {
    expectedApplication?: VisualApplicationIdentity;
    contract: typeof VISUAL_CONTRACT = VISUAL_CONTRACT;
    source = new VisualIssueSource();
    references: VisualReference[] = [];
    pages: VisualPage[] = [];
    decisions: VisualDecision[] = [];
}

export class VisualRender extends VisualArtifact {
    inputSha256 = '';
    inspected = false;
    fullPage = false;
}

export class VisualObservations {
    actions?: string;
    geometry = '';
    background = '';
    copy = '';
    hierarchy = '';
    artwork = '';
    borders = '';
    focusSelection = '';
    back = '';
}

export class VisualComparison {
    application?: VisualApplicationIdentity;
    referenceId = '';
    page = new VisualPage();
    referenceRender = new VisualRender();
    actualRender = new VisualRender();
    themeReferences: string[] = [];
    observations = new VisualObservations();
    fullShell = false;
    headSha = '';
    dirty = false;
    globalStyles: string[] = [];
    assets: string[] = [];
    fixtureLimitations = '';
    decisionIds: string[] = [];
}

export class VisualReviewEvidence {
    contract: typeof VISUAL_CONTRACT = VISUAL_CONTRACT;
    scopeHash = '';
    stage: 'design' | 'pr' = 'design';
    applicability: 'visual' | 'no-visible-change' = 'visual';
    rationale = '';
    sourceInventoryVerified = false;
    comparisons: VisualComparison[] = [];
    unresolved: string[] = [];
}

/** Tool-derived work authority; included in the scope digest and never supplied by the verdict author. */
export class VisualWorkIdentity {
    repository = '';
    ticket = '';
    designPath = '';
}

/** The exact source/design scope and revision given to ONE reviewer in ONE immutable round. */
export class FrozenVisualReview {
    independentAcceptance?: true;
    expectations?: VisualArtifact;
    applicationManifest?: VisualArtifact;
    workIdentity = new VisualWorkIdentity();
    scope = new VisualReviewScope();
    scopeHash = '';
    stage: 'design' | 'pr' = 'design';
    headSha = '';
    dirty = false;
    designResolution: VisualArtifact | null = null;
}

/** Canonical hash input shared by submission, persisted loading and external recovery consumers. */
export class ReviewVerdictContent {
    id = '';
    status = '';
    agent = '';
    model = '';
    output = '';
    visualEvidence?: VisualReviewEvidence;
}

export class VisualDesignVerdict {
    checklistId = '';
    round = 0;
    status = '';
    output = '';
}

/** Client-authoritative shell/style/asset identity, independent of submitted comparisons. */
export class VisualApplicationIdentity {
    shellId = '';
    sourcePaths: string[] = [];
    shell = new VisualArtifact();
    globalStyles: VisualArtifact[] = [];
    assets: VisualArtifact[] = [];
}
