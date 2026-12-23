/** Mails. The recipient is a list of addresses separated by commas. */
import { ArgoError, errorMessage } from '../../errors.ts';
import { quote } from '../../gotemplate/strconv.ts';
import { flag, integer, struct, text } from '../../settings/go-decode.ts';
import { goString, goStruct, optional } from '../go-types.ts';
import { parseMailAddress } from './mail-address.ts';
import { encodeHeader, formatMail } from './mail-message.ts';
import type { Notification } from './notification.ts';
import { nonEmpty, type ParseTemplate, serviceFactory, type Templater, templateFields } from './service.ts';
import { sendMail } from './smtp.ts';

/** Subject and body of a mail. Without a body the mail has the message of the notification. */
export const emailNotification = goStruct('services.EmailNotification', {
  subject: optional(goString),
  body: optional(goString),
});

/** Renders subject and body. */
export function emailTemplater(
  name: string,
  config: NonNullable<Notification['email']>,
  parse: ParseTemplate,
): Templater {
  const render = templateFields(name, config, ['subject', 'body'], parse);
  return (notification, vars) => {
    notification.email = { ...notification.email, ...nonEmpty(render(vars)) };
  };
}

const options = struct('services.EmailOptions', {
  host: text,
  port: { ...integer, type: 'int' },
  insecure_skip_verify: flag,
  username: text,
  password: text,
  from: text,
  html: flag,
});

/** Sends a mail through an SMTP server. The connection uses TLS when the server offers it. */
export const email = serviceFactory(options, (settings, context) => {
  const { host = '', port = 0, username = '', password = '', from = '' } = settings;
  const server = { host, port, insecure: settings.insecure_skip_verify ?? false, username, password };
  return {
    async send({ message = '', email: content }, { recipient }, signal) {
      const to = recipient.split(',').map((address) => address.replace(/^ +| +$/g, ''));
      const mail = {
        from,
        to,
        subject: content?.subject ?? '',
        body: content?.body || message,
        isHtml: settings.html ?? false,
        date: new Date(context.now()),
      };
      const envelope = { from: parseAddress(from), to: [...new Set(to.map(parseAddress))] };
      await sendMail(server, envelope, formatMail(mail), signal);
    },
  };
});

function parseAddress(field: string): string {
  // The original reads the encoded text.
  const encoded = encodeHeader(field);
  try {
    return parseMailAddress(encoded);
  } catch (error) {
    throw new ArgoError(
      'INVALID_ARGUMENT',
      `gomail: could not send email 1: gomail: invalid address ${quote(encoded)}: ${errorMessage(error)}`,
      { cause: error },
    );
  }
}
