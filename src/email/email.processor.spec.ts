import { Logger } from '@nestjs/common';
import { createTransport } from 'nodemailer';
import { EmailProcessor } from './email.processor';

jest.mock('nodemailer', () => {
  const actual = jest.requireActual<typeof import('nodemailer')>('nodemailer');
  return { ...actual, createTransport: jest.fn(actual.createTransport) };
});

describe('EmailProcessor with EMAIL_TRANSPORT=log', () => {
  const env = { ...process.env };
  afterEach(() => {
    process.env = { ...env };
    jest.restoreAllMocks();
  });

  it('writes the email, code included, to the log instead of sending it', async () => {
    process.env.EMAIL_TRANSPORT = 'log';
    process.env.NODE_ENV = 'development';
    const logged = jest
      .spyOn(Logger.prototype, 'log')
      .mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const result = await new EmailProcessor().process({
      id: '7',
      data: {
        to: 'ada@example.com',
        subject: 'Your code',
        text: 'Your code is 123456',
      },
    } as never);
    expect(result).toEqual({ messageId: 'log-7' });
    expect(logged.mock.calls.flat().join(' ')).toContain('123456');
  });

  it('is refused in production', () => {
    process.env.EMAIL_TRANSPORT = 'log';
    process.env.NODE_ENV = 'production';
    expect(() => new EmailProcessor()).toThrow(/refused in production/);
  });
});

describe('EmailProcessor SMTP settings', () => {
  const env = { ...process.env };
  afterEach(() => {
    process.env = { ...env };
    jest.restoreAllMocks();
  });

  it('treats blank settings in .env as unset', () => {
    Object.assign(process.env, {
      EMAIL_TRANSPORT: 'smtp',
      NODE_ENV: 'development',
      SMTP_HOST: '',
      SMTP_PORT: '',
      SMTP_USER: '',
      SMTP_PASS: '',
      SMTP_FROM: '',
    });
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.mocked(createTransport).mockClear();
    new EmailProcessor();
    expect(createTransport).toHaveBeenCalledWith(
      expect.objectContaining({
        host: 'smtp.gmail.com',
        port: 465,
        secure: true,
        auth: undefined,
      }),
    );
  });
});
