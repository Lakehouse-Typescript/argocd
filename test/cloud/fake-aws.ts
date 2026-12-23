/** AWS as seen by a program that looks for credentials. All keys are made up and open nothing. */

/** A request that a login has sent. */
export interface AwsCall {
  readonly method: string;
  readonly path: string;
  readonly body: string;
  /** The value of `Authorization`; only the part that says whose key signed, if it is a signature. */
  readonly login: string;
}

/** An answer of the fake. */
export interface FakeAnswer {
  readonly status: number;
  readonly body: string;
}

const EXPIRES = '2099-01-01T00:00:00Z';

/** Keys as the services of containers and instances give them. */
export const jsonKeys = (name: string): string =>
  JSON.stringify({
    Code: 'Success',
    Type: 'AWS-HMAC',
    AccessKeyId: `ASIAEXAMPLE${name}`,
    SecretAccessKey: `throwaway-secret-of-${name}`,
    Token: `throwaway/token+of==${name}`,
    Expiration: EXPIRES,
  });

/** Makes the entry for a request, without the parts that are different each time. */
export function awsCall(method: string, path: string, body: string, authorization = ''): AwsCall {
  const signer = /Credential=([^/]+)\/\d+\/([^,]+)/.exec(authorization);
  // The original sorts the fields.
  const query = new URLSearchParams(body.replace(/(RoleSessionName=(?:aws-go-sdk-)?)\d{19}\b/, '$1TIME'));
  query.sort();
  const login = signer ? `${signer[1]} ${signer[2]}` : authorization;
  return { method, path, body: query.toString(), login };
}

/** Answers like STS, a container and an instance. */
export function answerCall({ method, path, body }: AwsCall): FakeAnswer {
  if (path === '/latest/api/token') return { status: method === 'PUT' ? 200 : 405, body: 'metadata-token' };
  const roles = '/latest/meta-data/iam/security-credentials/';
  if (path === roles) return { status: 200, body: 'node-role' };
  if (path === `${roles}node-role`) return { status: 200, body: jsonKeys('NODE') };
  if (path === '/container') return { status: 200, body: jsonKeys('CONTAINER') };
  if (path === '/broken') return { status: 500, body: '{"code":"Broken","message":"try later"}' };
  if (path === '/empty') return { status: 200, body: '{}' };

  const query = new URLSearchParams(body);
  const action = query.get('Action') ?? '';
  const role = (query.get('RoleArn') ?? '').replace(/^.*\//, '');
  if (!action.startsWith('AssumeRole')) return { status: 404, body: '' };
  if (role === 'forbidden') {
    return {
      status: 403,
      body: '<ErrorResponse xmlns="https://sts.amazonaws.com/doc/2011-06-15/"><Error><Type>Sender</Type><Code>AccessDenied</Code><Message>Not authorized</Message></Error><RequestId>request-1</RequestId></ErrorResponse>',
    };
  }
  const user = `<AssumedRoleUser><Arn>arn:aws:sts::123456789012:assumed-role/${role}/s</Arn><AssumedRoleId>A:s</AssumedRoleId></AssumedRoleUser>`;
  const keys = `<Credentials><AccessKeyId>ASIAEXAMPLE${role}</AccessKeyId><SecretAccessKey>throwaway-secret-of-${role}</SecretAccessKey><SessionToken>throwaway/token+of==${role}</SessionToken><Expiration>${EXPIRES}</Expiration></Credentials>`;
  return {
    status: 200,
    body: `<${action}Response xmlns="https://sts.amazonaws.com/doc/2011-06-15/"><${action}Result>${user}${keys}</${action}Result><ResponseMetadata><RequestId>request-1</RequestId></ResponseMetadata></${action}Response>`,
  };
}
