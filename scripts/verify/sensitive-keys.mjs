// Verification only (AIUP-2): the identifying keys of captured responses and their placeholders.
// Shared by anonymize.mjs (which writes the placeholders) and test/fixtures.test.ts (which checks
// that every fixture holds exactly these placeholders).

/** Placeholders by key (compared in lower case). Keys of objects are replaced as a whole. */
export const SENSITIVE_KEYS = new Map(
  Object.entries({
    email: '<email>',
    accountid: '<account-id>',
    chatgptaccountid: '<account-id>',
    userid: '<user-id>',
    workspacename: '<workspace-name>',
    installationid: '<installation-id>',
    servername: '<server-name>',
    environmentid: '<environment-id>',
    codexhome: '<codex-home>',
    conversation_id: '<conversation-id>',
    session_id: '<session-id>',
    session_name: '<session-name>',
    prompt_id: '<prompt-id>',
    transcript_path: '/home/user/.claude/projects/project/session.jsonl',
    cwd: '/home/user/project',
    current_dir: '/home/user/project',
    project_dir: '/home/user/project',
    original_cwd: '/home/user/project',
    scratchpad_dir: '<scratchpad-dir>',
    scratchpad_path: '<scratchpad-dir>',
    memory_paths: '<memory-path>',
    additional_directories: '/home/user/other',
    messaging_socket_path: '<socket-path>',
    credential_expires_at: '<credential-expires-at>',
    added_dirs: '/home/user/other',
    git_worktree: '<worktree>',
    repo: '<repo>',
    pr: '<pr>',
    worktree: '<worktree>',
  }),
);
