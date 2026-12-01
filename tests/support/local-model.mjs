import http from 'node:http';
import { once } from 'node:events';

export async function localModel(t, respond) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    requests.push(JSON.parse(body));
    const answer = await respond(requests.at(-1), req, res);
    if (answer !== undefined) res.end(JSON.stringify({choices:[{message:{content:JSON.stringify(answer)}}]}));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  return {endpoint: 'http://127.0.0.1:' + server.address().port + '/v1/chat/completions', model:'mock', requests};
}
