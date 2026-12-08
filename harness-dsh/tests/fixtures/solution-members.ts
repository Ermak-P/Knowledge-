import {posix} from 'node:path'

// Independent oracle for classic .sln fixtures, not a production parser.
// Preserve registration order and count duplicates; do not call the guard
// being tested to determine the expected project membership.
export function fixtureSolutionMembers(solution:string,text:string):string[]{
  return [...text.matchAll(/^\s*Project\("[^"]+"\)\s*=\s*"[^"]+",\s*"([^"]+\.csproj)",\s*"[^"]+"\s*$/gim)]
    .map(match=>posix.normalize(posix.join(posix.dirname(solution),match[1].replaceAll('\\','/'))))
}
