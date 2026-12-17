// @ove/facility-api v1 — the one public contract of OVE-HWM.
// Authoritative schemas. JSON Schema for non-TypeScript clients is generated from these with Zod 4's own JSON Schema output.
export * from './common';
export * from './topology';
export * from './state';
export * from './operations';
export * from './events';
export * from './people';
export * from './requests';
export * from './frames';
export * from './setup';
export * from './enrolment';
export * from './configuration';

/** Route table: method, path, request and response schema names. The controller and the generated client both read it. */
export const routes = {
  sites:            { method: 'GET',    path: '/sites',                 res: 'Page<Site>' },
  site:             { method: 'GET',    path: '/sites/{id}',            res: 'Site' },
  rooms:            { method: 'GET',    path: '/rooms',                 res: 'Page<Room>' },
  room:             { method: 'GET',    path: '/rooms/{id}',            res: 'Room' },
  walls:            { method: 'GET',    path: '/walls',                 res: 'Page<Wall>' },
  wall:             { method: 'GET',    path: '/walls/{id}',            res: 'Wall' },
  node:             { method: 'GET',    path: '/nodes/{id}',            res: 'Node' },
  panel:            { method: 'GET',    path: '/panels/{id}',           res: 'Panel' },
  topologyVersion:  { method: 'GET',    path: '/topology/version',      res: '{ generation: int }' },
  state:            { method: 'GET',    path: '/state',                 res: 'StateSnapshot' },
  stateStream:      { method: 'GET',    path: '/state/stream',          res: 'SSE<OutputState|NodeState|PanelState|BridgeState|WallSummary|Operation|Frame>' },
  series:           { method: 'GET',    path: '/series',                res: 'Series' },
  frames:           { method: 'GET',    path: '/frames',                res: '{ items: Frame[] }' },
  frameImage:       { method: 'GET',    path: '/frames/{output}/image', req: 'FrameImageQuery', res: 'image (ETag; If-None-Match → 304; x-frame-size says which size was served)' },
  wallMapping:      { method: 'GET',    path: '/walls/{id}/mapping',    res: 'WallMapping' },
  wallSetup:        { method: 'GET',    path: '/walls/{id}/setup',      res: 'WallSetup (404 when the wall is not in setup)' },
  startWallSetup:   { method: 'POST',   path: '/walls/{id}/setup',      req: 'WallSetupStart', res: 'WallSetup' },
  updateWallSetup:  { method: 'PUT',    path: '/walls/{id}/setup',      req: 'WallSetupDraft', res: 'WallSetup' },
  flashWallSetup:   { method: 'POST',   path: '/walls/{id}/setup/flash', req: 'WallSetupFlash', res: '204' },
  saveWallSetup:    { method: 'POST',   path: '/walls/{id}/setup/save', req: '{ version }', res: 'WallMapping' },
  cancelWallSetup:  { method: 'DELETE', path: '/walls/{id}/setup',      res: '204' },
  enrolments:       { method: 'GET',    path: '/enrolments',            res: '{ items: Enrolment[] }' },
  approveEnrolment: { method: 'POST',   path: '/enrolments/{fingerprint}/approve', req: 'EnrolmentApprove', res: 'EnrolledMachine' },
  refuseEnrolment:  { method: 'POST',   path: '/enrolments/{fingerprint}/refuse',  res: 'Enrolment' },
  forgetEnrolment:  { method: 'DELETE', path: '/enrolments/{fingerprint}', res: '204' },
  machines:         { method: 'GET',    path: '/machines',              res: '{ items: EnrolledMachine[] }' },
  configuration:    { method: 'GET',    path: '/configuration',         res: 'Configuration' },
  importConfiguration: { method: 'PUT', path: '/configuration',         req: 'ConfigurationImport', res: 'Configuration' },
  putConfigObject:  { method: 'PUT',    path: '/configuration/{kind}/{id}', req: 'ConfigurationPut', res: 'Configuration' },
  putConfigSingle:  { method: 'PUT',    path: '/configuration/{kind}',  req: 'ConfigurationPut (kind images or models)', res: 'Configuration' },
  deleteConfigObject: { method: 'DELETE', path: '/configuration/{kind}/{id}?version=', res: 'Configuration' },
  configurationHistory: { method: 'GET', path: '/configuration/history', res: '{ items: ConfigurationChange[] }' },
  restoreConfiguration: { method: 'POST', path: '/configuration/history/{version}/restore', req: '{ version }', res: 'Configuration' },
  unenrolMachine:   { method: 'DELETE', path: '/machines/{id}',         res: '204' },
  watchFrames:      { method: 'POST',   path: '/frames/watches',        req: 'FrameWatchRequest', res: 'FrameWatch' },
  renewFrameWatch:  { method: 'PUT',    path: '/frames/watches/{id}',   req: 'FrameWatchRenew', res: 'FrameWatch' },
  endFrameWatch:    { method: 'DELETE', path: '/frames/watches/{id}',   res: '204' },
  schedule:         { method: 'GET',    path: '/schedule',              res: 'Transition[]' },
  holds:            { method: 'GET',    path: '/holds',                 res: 'Hold[]' },
  createHold:       { method: 'POST',   path: '/holds',                 req: 'HoldRequest', res: 'Hold' },
  deleteHold:       { method: 'DELETE', path: '/holds/{id}',            res: 'void' },
  createOperation:  { method: 'POST',   path: '/operations',            req: 'OperationRequest', res: 'Operation' },
  operation:        { method: 'GET',    path: '/operations/{id}',       res: 'Operation' },
  operations:       { method: 'GET',    path: '/operations',            res: 'Page<Operation>' },
  capture:          { method: 'GET',    path: '/captures/{id}',         res: '302 to a short-lived URL' },
  events:           { method: 'GET',    path: '/events',                query: 'EventQuery', res: 'Page<Event>' },
  eventStream:      { method: 'GET',    path: '/events/stream',         query: 'EventQuery', res: 'SSE<Event>' },
  alerts:           { method: 'GET',    path: '/alerts',                res: 'Page<Alert>' },
  alertStream:      { method: 'GET',    path: '/alerts/stream',         res: 'SSE<Alert>' },
  ackAlert:         { method: 'POST',   path: '/alerts/{id}/acknowledge', res: 'Alert' },
  me:               { method: 'GET',    path: '/me',                    res: 'Me' },
  allowedActions:   { method: 'GET',    path: '/me/allowed-actions',    res: 'AllowedActions' },
  people:           { method: 'GET',    path: '/people',                res: 'Page<Person>' },
  createPerson:     { method: 'POST',   path: '/people',                req: 'PersonRequest', res: 'Person' },
  updatePerson:     { method: 'PATCH',  path: '/people/{id}',           req: 'PersonPatch', res: 'Person' },
  grants:           { method: 'GET',    path: '/grants',                res: 'Page<Grant>' },
  createGrant:      { method: 'POST',   path: '/grants',                req: 'GrantRequest', res: 'Grant' },
  deleteGrant:      { method: 'DELETE', path: '/grants/{id}',           res: 'void' },
  clients:          { method: 'GET',    path: '/clients',               res: 'Page<Client>' },
  createClient:     { method: 'POST',   path: '/clients',               req: 'ClientRequest', res: 'Client' },
  updateClient:     { method: 'PATCH',  path: '/clients/{id}',          req: 'ClientPatch', res: 'Client' },
  connections:      { method: 'GET',    path: '/connections',           res: 'Page<Connection>' },
  deleteConnection: { method: 'DELETE', path: '/connections/{id}',      res: 'void' },
  audit:            { method: 'GET',    path: '/audit',                 res: 'Page<AuditRecord>' },
  health:           { method: 'GET',    path: '/health',                res: '{ ok: boolean }' },
  version:          { method: 'GET',    path: '/version',               res: '{ api: string, package: string, build: string }' }
} as const;

export type RouteName = keyof typeof routes;
export const API_VERSION = 'v1';
export const PACKAGE_VERSION = '1.0.0-draft.2';
