import { Logger, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { OnGatewayInit, WebSocketGateway, WebSocketServer } from '@nestjs/websockets';
import pg from 'pg';
import type { Namespace, Socket } from 'socket.io';
import { WEB_ROLES_ALL } from '../../common/decorators/roles.decorator';
import type { AccessTokenClaims } from '../../common/types/auth-user';
import type { Env } from '../../config/env.validation';
import { PrismaService } from '../../infra/prisma/prisma.service';
import { TokenService } from '../auth/token.service';

type LiveEvent = { event: 'punch.created' | 'alert.created' | 'ping.received'; id: string; user_id: string };
type Session = Pick<AccessTokenClaims, 'sub' | 'tv'> & { exp: number };
const events = new Set(['punch.created', 'alert.created', 'ping.received']);

@WebSocketGateway({ namespace: '/live', transports: ['websocket'] })
export class LiveGateway implements OnGatewayInit, OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(LiveGateway.name);
  private listener?: pg.Client;
  private reconnect?: NodeJS.Timeout;
  private closing = false;

  @WebSocketServer() private readonly namespace!: Namespace;

  constructor(private readonly config: ConfigService<Env, true>, private readonly db: PrismaService, private readonly tokens: TokenService) {}

  afterInit(namespace: Namespace) {
    namespace.use((socket, next) => void this.authorize(socket).then(() => next(), () => next(new Error('Unauthorized'))));
    namespace.on('connection', socket => {
      const session = socket.data.session as Session;
      const expires = setTimeout(() => socket.disconnect(), Math.max(0, session.exp * 1000 - Date.now()));
      expires.unref();
      socket.once('disconnect', () => clearTimeout(expires));
    });
  }

  async onApplicationBootstrap() { await this.listen(); }

  async onModuleDestroy() {
    this.closing = true;
    clearTimeout(this.reconnect);
    await this.listener?.end();
  }

  private async authorize(socket: Socket) {
    const token: unknown = socket.handshake.auth.token ?? socket.handshake.headers.authorization?.replace(/^Bearer /, '');
    if (typeof token !== 'string') throw new Error('Missing token');
    const claims = await this.tokens.verifyAccessToken(token);
    const user = await this.db.user.findUnique({
      where: { id: claims.sub }, select: { role: true, tokenVersion: true, status: true, deletedAt: true },
    });
    if (!user || user.deletedAt || user.status !== 'ACTIVE' || user.tokenVersion !== claims.tv
        || !WEB_ROLES_ALL.some(role => role === user.role)) throw new Error('Invalid session');
    if (typeof claims.exp !== 'number') throw new Error('Invalid expiration');
    if (claims.did) {
      const deviceUid = socket.handshake.headers['x-device-id'];
      if (typeof deviceUid !== 'string') throw new Error('Invalid device');
      const device = await this.db.device.findFirst({ where: {
        id: claims.did, userId: claims.sub, deviceUid,
        status: 'APPROVED', isRooted: false, isEmulator: false,
      }, select: { id: true } });
      if (!device) throw new Error('Invalid device');
    }
    socket.data.session = { sub: claims.sub, tv: claims.tv, exp: claims.exp } satisfies Session;
  }

  private async listen() {
    if (this.closing) return;
    const client = new pg.Client({ connectionString: this.config.get('DATABASE_URL', { infer: true }), connectionTimeoutMillis: 3_000, keepAlive: true });
    this.listener = client;
    client.on('error', err => this.logger.warn({ err }, 'Database live-feed connection failed'));
    client.once('end', () => this.retry(client));
    client.on('notification', message => {
      if (message.channel !== 'attendance_live' || !message.payload) return;
      void this.publish(message.payload).catch(err => this.logger.warn({ err }, 'Could not emit live event'));
    });
    try {
      await client.connect();
      await client.query('LISTEN attendance_live');
    } catch (err) {
      this.logger.warn({ err }, 'Could not start database live feed');
      await client.end().catch(() => undefined);
      this.retry(client);
    }
  }

  private retry(client: pg.Client) {
    if (this.listener !== client) return;
    this.listener = undefined;
    if (this.closing) return;
    this.reconnect = setTimeout(() => void this.listen(), 2_000);
    this.reconnect.unref();
  }

  private async publish(payload: string) {
    const { event, id, user_id } = JSON.parse(payload) as LiveEvent;
    const sockets = [...this.namespace.sockets.values()];
    if (!events.has(event) || !sockets.length) return;
    const employee = await this.db.user.findFirst({ where: { id: user_id, deletedAt: null }, select: { managerId: true, companyId: true } });
    if (!employee) return;
    const recipients = await this.db.user.findMany({
      where: { id: { in: [...new Set(sockets.map(socket => (socket.data.session as Session).sub))] },
        status: 'ACTIVE', deletedAt: null, companyId: employee.companyId, OR: [
          { role: { in: ['SUPER_ADMIN', 'ADMIN'] } },
          ...(employee.managerId ? [{ id: employee.managerId, role: 'MANAGER' as const }] : []),
        ] },
      select: { id: true, tokenVersion: true },
    });
    const versions = new Map(recipients.map(user => [user.id, user.tokenVersion]));
    for (const socket of sockets) {
      const session = socket.data.session as Session;
      if (versions.get(session.sub) === session.tv && session.exp * 1000 > Date.now()) socket.emit(event, { id, user_id });
    }
  }
}
