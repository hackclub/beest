import {
  Injectable,
  NotFoundException,
  BadRequestException,
  Logger,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { QueryFailedError, Repository } from 'typeorm';
import type * as Puppeteer from 'puppeteer';
import * as QRCode from 'qrcode';
import { randomUUID } from 'crypto';
import { existsSync, readFileSync } from 'fs';
import { resolve } from 'path';
import { Certificate } from '../entities/certificate.entity';
import { Order } from '../entities/order.entity';
import { User } from '../entities/user.entity';
import { AuditLogService } from '../audit-log/audit-log.service';

@Injectable()
export class CertificateService {
  private readonly logger = new Logger(CertificateService.name);

  constructor(
    @InjectRepository(Certificate)
    private readonly certificateRepo: Repository<Certificate>,
    @InjectRepository(Order)
    private readonly orderRepo: Repository<Order>,
    @InjectRepository(User)
    private readonly userRepo: Repository<User>,
    private readonly auditLogService: AuditLogService,
  ) {}

  /**
   * Generate or update a certificate for an order.
   * - For regular shop items: aggregates all fulfilled non-grant orders for
   *   the user and generates or updates 1 certificate when the total reaches
   *   30 Pipes.
   * - For grant items: aggregates all fulfilled grant orders for the user,
   *   regardless of grant type, into one certificate. Only generates/updates a
   *   certificate if total aggregated pipes reaches 30.
   *   The grant value is calculated as $5 * total pipe number.
   */
  async generateCertificateForOrder(
    orderId: string,
  ): Promise<Certificate | null> {
    const order = await this.orderRepo.findOne({
      where: { id: orderId },
      relations: { user: true, shopItem: true },
    });

    if (!order) {
      throw new NotFoundException('Order not found');
    }

    if (!order.certificateRequested || order.status !== 'fulfilled') {
      return null;
    }

    const user =
      order.user ||
      (await this.userRepo.findOne({ where: { id: order.userId } }));
    if (!user) {
      throw new NotFoundException('User not found');
    }

    const recipientName = user.nickname || user.name || 'Recipient';

    // Determine if this order is for a grant item
    const isGrantOrder = !!(
      order.shopItem?.isGrant ||
      order.hcbCardGrantId ||
      order.siloGrantId ||
      order.itemName.toLowerCase().includes('grant')
    );

    if (isGrantOrder) {
      // All grant types share one aggregate certificate for this user.
      const userOrders = await this.orderRepo.find({
        where: { userId: order.userId, status: 'fulfilled' },
        relations: { shopItem: true },
      });

      const matchingGrantOrders = userOrders.filter((o) => {
        const oIsGrant = !!(
          o.shopItem?.isGrant ||
          o.hcbCardGrantId ||
          o.siloGrantId ||
          o.itemName.toLowerCase().includes('grant')
        );
        return oIsGrant;
      });

      const totalPipes = matchingGrantOrders.reduce(
        (sum, o) => sum + o.pipesSpent,
        0,
      );
      const awardItem = [...new Set(
        matchingGrantOrders.map((o) => o.itemName.trim()),
      )].sort().join(', ');

      // Certificates are awarded once at least 30 Pipes have been spent.
      if (totalPipes < 30) {
        this.logger.debug(
          `Skipping certificate generation for grant "${order.itemName}": total pipes (${totalPipes}) is below 30`,
        );
        return null;
      }

      // Grant value is $5 per pipe (5 * pipe no.)
      const grantValue = totalPipes * 5;

      // One grant certificate is maintained for each user.
      let existingCert = await this.findGrantCertificate(order.userId);

      if (existingCert) {
        const certificateText = this.formatCertificateText(
          recipientName,
          totalPipes,
          awardItem,
          true,
          grantValue,
        );

        // Sync runs when the certificates page is opened. Avoid a database write
        // and audit entry when the aggregate has not changed.
        const changed =
          existingCert.recipientName !== recipientName ||
          existingCert.approvedHours !== totalPipes ||
          existingCert.grantValue !== grantValue ||
          existingCert.awardItem !== awardItem ||
          existingCert.certificateText !== certificateText;

        if (!changed) {
          return existingCert;
        }

        // Keep the original order as the certificate's source order. Replacing it
        // with whichever grant order happens to sync last would make every sync a write.
        existingCert.recipientName = recipientName;
        existingCert.approvedHours = totalPipes;
        existingCert.grantValue = grantValue;
        existingCert.awardItem = awardItem;
        existingCert.certificateText = certificateText;

        const updated = await this.certificateRepo.save(existingCert);

        await this.auditLogService.log(
          order.userId,
          'certificate_updated',
          `Grant certificate updated for ${awardItem}: ${totalPipes} Pipes ($${grantValue})`,
        );

        return updated;
      }

      // Create new aggregated grant certificate
      const certificateNumber = await this.generateCertificateNumber();
      const certificateText = this.formatCertificateText(
        recipientName,
        totalPipes,
        awardItem,
        true,
        grantValue,
      );

      const certificate = this.certificateRepo.create({
        userId: order.userId,
        orderId: order.id,
        recipientName,
        approvedHours: totalPipes,
        awardItem,
        grantValue,
        isGrant: true,
        certificateNumber,
        certificateText,
      });

      let saved: Certificate;
      try {
        saved = await this.certificateRepo.save(certificate);
      } catch (error) {
        // The partial unique index protects this path when two fulfilments are
        // processed concurrently. Return the winner rather than issuing a second
        // certificate or turning a harmless sync race into an error.
        if (
          error instanceof QueryFailedError &&
          (error as QueryFailedError & { code?: string }).code === '23505'
        ) {
          const concurrentCertificate = await this.findGrantCertificate(order.userId);
          if (concurrentCertificate) {
            return concurrentCertificate;
          }
        }
        throw error;
      }

      await this.auditLogService.log(
        order.userId,
        'certificate_generated',
        `Grant certificate generated for ${awardItem}: ${totalPipes} Pipes ($${grantValue})`,
      );

      return saved;
    }

    // --- Non-grant order certificate logic ---
    const userOrders = await this.orderRepo.find({
      where: { userId: order.userId, status: 'fulfilled' },
      relations: { shopItem: true },
    });
    const matchingNormalOrders = userOrders.filter(
      (candidate) =>
        !(
          candidate.shopItem?.isGrant ||
          candidate.hcbCardGrantId ||
          candidate.siloGrantId ||
          candidate.itemName.toLowerCase().includes('grant')
        ),
    );
    const totalPipes = matchingNormalOrders.reduce(
      (sum, candidate) => sum + candidate.pipesSpent,
      0,
    );

    if (totalPipes < 30) {
      this.logger.debug(
        `Skipping certificate generation for user ${order.userId}: ${totalPipes} Pipes is less than 30`,
      );
      return null;
    }

    const existingCertificate = await this.certificateRepo.findOne({
      where: { userId: order.userId, isGrant: false },
    });
    if (existingCertificate) {
      const awardItem = [
        ...new Set(matchingNormalOrders.map((candidate) => candidate.itemName.trim())),
      ].join(', ');
      const certificateText = this.formatCertificateText(
        recipientName,
        totalPipes,
        awardItem,
      );
      const changed =
        existingCertificate.recipientName !== recipientName ||
        existingCertificate.approvedHours !== totalPipes ||
        existingCertificate.awardItem !== awardItem ||
        existingCertificate.certificateText !== certificateText;

      if (!changed) return existingCertificate;

      existingCertificate.recipientName = recipientName;
      existingCertificate.approvedHours = totalPipes;
      existingCertificate.awardItem = awardItem;
      existingCertificate.certificateText = certificateText;
      const updated = await this.certificateRepo.save(existingCertificate);
      await this.auditLogService.log(
        order.userId,
        'certificate_updated',
        `Certificate updated for ${awardItem}: ${totalPipes} Pipes`,
      );
      return updated;
    }

    const approvedHours = totalPipes;
    const awardItem = [
      ...new Set(matchingNormalOrders.map((candidate) => candidate.itemName.trim())),
    ].join(', ');
    const certificateNumber = await this.generateCertificateNumber();
    const certificateText = this.formatCertificateText(
      recipientName,
      approvedHours,
      awardItem,
      false,
    );

    const certificate = this.certificateRepo.create({
      userId: order.userId,
      orderId: matchingNormalOrders[0]?.id ?? order.id,
      recipientName,
      approvedHours,
      awardItem,
      isGrant: false,
      certificateNumber,
      certificateText,
    });

    let saved: Certificate;
    try {
      saved = await this.certificateRepo.save(certificate);
    } catch (error) {
      if (
        error instanceof QueryFailedError &&
        (error as QueryFailedError & { code?: string }).code === '23505'
      ) {
        const concurrentCertificate = await this.certificateRepo.findOne({
          where: { userId: order.userId, isGrant: false },
        });
        if (concurrentCertificate) {
          return concurrentCertificate;
        }
      }
      throw error;
    }

    await this.auditLogService.log(
      order.userId,
      'certificate_generated',
      `Certificate generated for ${awardItem}: ${approvedHours} Pipes`,
    );

    return saved;
  }

  /**
   * Backfill certificates for any fulfilled orders that were missed earlier.
   * Safe to call on page load because generateCertificateForOrder() is idempotent.
   */
  async syncCertificatesForUser(userId: string): Promise<void> {
    const fulfilledOrders = await this.orderRepo.find({
      where: { userId, status: 'fulfilled', certificateRequested: true },
      select: { id: true },
    });

    if (!fulfilledOrders.length) {
      return;
    }

    for (const order of fulfilledOrders) {
      try {
        await this.generateCertificateForOrder(order.id);
      } catch (error) {
        this.logger.error(
          `Failed to sync certificate for order ${order.id}:`,
          error,
        );
      }
    }
  }

  /**
   * Generate a unique certificate number
   * Format: CERT-YYYY-RANDOM. Randomness avoids collisions during concurrent fulfilments.
   */
  private async generateCertificateNumber(): Promise<string> {
    const year = new Date().getFullYear();
    return `CERT-${year}-${randomUUID().replace(/-/g, '').slice(0, 12).toUpperCase()}`;
  }

  /**
   * Grant certificates are unique per user. The award item contains the
   * normalized list of all grant types included in the aggregate.
   */
  private findGrantCertificate(userId: string): Promise<Certificate | null> {
    return this.certificateRepo.findOne({
      where: {
        userId,
        isGrant: true,
      },
    });
  }

  /**
   * Format the certificate text
   */
  private formatCertificateText(
    recipientName: string,
    approvedHours: number,
    awardItem: string,
    isGrant: boolean = false,
    grantValue?: number | null,
  ): string {
    const displayAward = isGrant
      ? `${awardItem} ($${grantValue ?? approvedHours * 5} USD Grant)`
      : awardItem;
    return `This certificate recognizes ${recipientName}'s fulfilled Beest by Hack Club shop order. ${recipientName} is hereby awarded ${displayAward}, purchased for ${approvedHours} Pipes.`;
  }

  /**
   * Generate PDF for the certificate
   */
  async generateCertificatePdf(certificate: Certificate): Promise<Buffer> {
    const html = await this.generateCertificateHtml(certificate);

    let browser: Puppeteer.Browser | null = null;
    try {
      const puppeteer = await import('puppeteer');
      browser = await puppeteer.launch({
        headless: true,
        args: ['--no-sandbox', '--disable-setuid-sandbox'],
        executablePath: this.getBrowserExecutablePath(),
      });

      const page = await browser.newPage();
      await page.setContent(html, { waitUntil: 'domcontentloaded' });

      const pdf = await page.pdf({
        format: 'A4',
        margin: { top: 0, right: 0, bottom: 0, left: 0 },
        landscape: true,
        printBackground: true,
      });

      return Buffer.from(pdf);
    } catch (error) {
      this.logger.error('Failed to generate certificate PDF:', error);
      throw new BadRequestException('Failed to generate certificate PDF');
    } finally {
      if (browser) {
        await browser.close();
      }
    }
  }

  /**
   * Generate a PNG screenshot for the certificate HTML.
   */
  async generateCertificatePng(certificate: Certificate): Promise<Buffer> {
    const html = await this.generateCertificateHtml(certificate);
    let browser: Puppeteer.Browser | null = null;
    try {
      const puppeteer = await import('puppeteer');
      browser = await puppeteer.launch({
        headless: true,
        args: ['--no-sandbox', '--disable-setuid-sandbox'],
        executablePath: this.getBrowserExecutablePath(),
      });

      const page = await browser.newPage();
      // reasonable viewport for a certificate thumbnail/full preview
      await page.setViewport({
        width: 1400,
        height: 900,
        deviceScaleFactor: 1,
      });
      await page.setContent(html, { waitUntil: 'domcontentloaded' });

      // capture a PNG of the visible viewport
      const png = await page.screenshot({ type: 'png', omitBackground: false });
      return Buffer.from(png);
    } catch (error) {
      this.logger.error('Failed to generate certificate PNG:', error);
      throw new BadRequestException('Failed to generate certificate thumbnail');
    } finally {
      if (browser) await browser.close();
    }
  }

  /**
   * Generate HTML for the certificate (styled e-certificate with logo)
   */
  generateLegacyCertificateHtml(certificate: Certificate): string {
    const {
      recipientName,
      approvedHours,
      awardItem,
      certificateNumber,
      createdAt,
    } = certificate;
    const formattedDate = new Date(createdAt).toLocaleDateString('en-US', {
      year: 'numeric',
      month: 'long',
      day: 'numeric',
    });

    return `
<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Certificate of Achievement - ${recipientName}</title>
  <style>
    * {
      margin: 0;
      padding: 0;
      box-sizing: border-box;
    }

    body {
      font-family: 'Georgia', 'Garamond', serif;
      background: linear-gradient(135deg, #667eea 0%, #764ba2 100%);
      display: flex;
      justify-content: center;
      align-items: center;
      min-height: 100vh;
      padding: 20px;
    }

    .certificate-container {
      width: 100%;
      max-width: 900px;
      height: 100vh;
      max-height: 600px;
      background: linear-gradient(to bottom, #fff9f0 0%, #ffffff 50%, #f0f8ff 100%);
      border: 4px solid #d4af37;
      box-shadow:
        0 0 30px rgba(0, 0, 0, 0.3),
        inset 0 0 0 2px #e8d5b7,
        inset 0 0 0 4px #d4af37;
      position: relative;
      overflow: hidden;
      display: flex;
      flex-direction: column;
      justify-content: space-between;
      padding: 40px 60px;
    }

    .certificate-container::before {
      content: '';
      position: absolute;
      top: -50%;
      right: -50%;
      width: 200%;
      height: 200%;
      background:
        radial-gradient(circle at 20% 50%, rgba(102, 126, 234, 0.05) 0%, transparent 50%),
        radial-gradient(circle at 80% 80%, rgba(118, 75, 162, 0.05) 0%, transparent 50%);
      animation: float 20s ease-in-out infinite;
    }

    @keyframes float {
      0%, 100% { transform: translate(0, 0); }
      25% { transform: translate(-20px, -20px); }
      50% { transform: translate(-40px, -40px); }
      75% { transform: translate(-20px, -20px); }
    }

    .certificate-content {
      position: relative;
      z-index: 1;
      display: flex;
      flex-direction: column;
      align-items: center;
      text-align: center;
      gap: 8px;
    }

    .logo-section {
      display: flex;
      justify-content: center;
      align-items: center;
      gap: 15px;
      margin-bottom: 5px;
    }

    .hack-club-logo {
      height: 50px;
      display: flex;
      align-items: center;
      font-weight: bold;
      font-size: 22px;
      color: #d4af37;
      text-shadow: 2px 2px 4px rgba(0, 0, 0, 0.1);
    }

    .logo-separator {
      width: 3px;
      height: 35px;
      background: linear-gradient(to bottom, #667eea, #764ba2);
      border-radius: 2px;
    }

    .beest-text {
      font-size: 20px;
      font-weight: bold;
      color: #667eea;
      letter-spacing: 2px;
    }

    .certificate-title {
      font-size: 36px;
      font-weight: bold;
      color: #333;
      margin: 15px 0 10px;
      letter-spacing: 3px;
      text-transform: uppercase;
      background: linear-gradient(135deg, #667eea, #764ba2);
      -webkit-background-clip: text;
      -webkit-text-fill-color: transparent;
      background-clip: text;
    }

    .certificate-text {
      font-size: 14px;
      line-height: 1.6;
      color: #444;
      max-width: 700px;
      margin: 10px 0;
      font-style: italic;
    }

    .recipient-name {
      font-size: 28px;
      font-weight: bold;
      color: #d4af37;
      margin: 10px 0;
      letter-spacing: 1px;
      text-decoration: underline;
      text-decoration-style: wavy;
      text-decoration-color: #667eea;
      text-underline-offset: 6px;
    }

    .footer-section {
      display: flex;
      justify-content: space-between;
      align-items: flex-end;
      margin-top: 15px;
      padding-top: 15px;
      border-top: 2px solid #d4af37;
    }

    .signature-block {
      text-align: center;
      flex: 1;
    }

    .signature-line {
      width: 150px;
      height: 2px;
      background: linear-gradient(to right, #667eea, #764ba2);
      margin: 8px auto 3px;
      border-radius: 1px;
    }

    .signature-title {
      font-size: 11px;
      color: #666;
      font-weight: bold;
      letter-spacing: 0.5px;
    }

    .certificate-number {
      font-size: 10px;
      color: #999;
      margin-top: 10px;
      font-family: 'Courier New', monospace;
      letter-spacing: 1px;
    }

    .date-issued {
      font-size: 12px;
      color: #667eea;
      font-weight: 600;
    }

    @media print {
      body {
        background: white;
        padding: 0;
      }

      .certificate-container {
        box-shadow: none;
        max-width: 100%;
        aspect-ratio: auto;
        height: 11in;
        width: 14in;
      }
    }
  </style>
</head>
<body>
  <div class="certificate-container">
    <div class="certificate-content">
      <div class="logo-section">
        <div class="hack-club-logo">🚩</div>
        <div class="logo-separator"></div>
        <div class="beest-text">BEEST</div>
      </div>

      <div class="certificate-title">Certificate of Achievement</div>

      <div class="certificate-text">
        This is to certify that
      </div>

      <div class="recipient-name">${recipientName}</div>

      <div class="certificate-text">
        has successfully completed a project comprising <strong>${approvedHours} approved hours</strong> under the Beest by Hack Club program. In recognition of the successful completion of this project, <strong>${recipientName}</strong> is hereby awarded <strong>${awardItem}</strong> in commendation of their dedication, perseverance, and technical excellence, and in recognition of their exceptional merit and ability.
      </div>

      <div class="footer-section">
        <div class="signature-block">
          <div class="signature-line"></div>
          <div class="signature-title">Euan Ripper</div>
          <div class="date-issued">Organizer<br>YSWS</div>
        </div>
        <div class="signature-block">
          <div class="signature-title">Zach Latta</div>
          <div class="date-issued">CEO<br>Hack Club</div>
          <div class="certificate-number">Cert. #${certificateNumber}</div>
        </div>
      </div>
    </div>
  </div>
</body>
</html>
    `;
  }

  /**
   * The issued certificate template. This intentionally matches
   * backend/example-certificate.html, which is packaged with the backend image.
   */
  async generateCertificateHtml(certificate: Certificate): Promise<string> {
    const name = this.escapeHtml(certificate.recipientName);
    const award = this.escapeHtml(certificate.awardItem);
    const number = this.escapeHtml(certificate.certificateNumber);
    const pipes = certificate.approvedHours;
    const isGrant = certificate.isGrant;
    const grantVal = certificate.grantValue ?? (isGrant ? pipes * 5 : null);
    const displayAward = grantVal !== null ? `${award} ($${grantVal} USD Grant)` : award;
    const verificationUrl = this.getVerificationUrl(certificate.certificateNumber);
    const verificationQr = await QRCode.toDataURL(verificationUrl, {
      errorCorrectionLevel: 'M',
      margin: 1,
      width: 260,
      color: { dark: '#514b46', light: '#F9F6EE' },
    });

    // The template is packaged with the backend image (see backend/Dockerfile).
    const templatePath = resolve(process.cwd(), 'example-certificate.html');

    if (existsSync(templatePath)) {
      const fallbackBackgroundPath = resolve(
        process.cwd(),
        'certificate-background-v2.png',
      );
      const backgroundPath = fallbackBackgroundPath;
      const stoneBreakerPath = resolve(process.cwd(), 'certificate-font.woff2');
      const recognitionLogosPath = resolve(
        process.cwd(),
        'certificate-recognition-logos.png',
      );
      const gearIconPath = resolve(process.cwd(), 'certificate-gear.svg');
      const hackClubFlagPath = resolve(process.cwd(), 'certificate-flag.svg');
      const beestLogoPath = resolve(process.cwd(), 'certificate-beest-logo.webp');
      const background = existsSync(backgroundPath)
        ? `data:${backgroundPath.endsWith('.webp') ? 'image/webp' : 'image/png'};base64,${readFileSync(backgroundPath).toString('base64')}`
        : '';
      const stoneBreakerFont = existsSync(stoneBreakerPath)
        ? `data:font/woff2;base64,${readFileSync(stoneBreakerPath).toString('base64')}`
        : '';
      const recognitionLogos = existsSync(recognitionLogosPath)
        ? `data:image/png;base64,${readFileSync(recognitionLogosPath).toString('base64')}`
        : '';
      const gearIcon = existsSync(gearIconPath)
        ? `data:image/svg+xml;base64,${readFileSync(gearIconPath).toString('base64')}`
        : '';
      const hackClubFlag = existsSync(hackClubFlagPath)
        ? `data:image/svg+xml;base64,${readFileSync(hackClubFlagPath).toString('base64')}`
        : '';
      const beestLogo = existsSync(beestLogoPath)
        ? `data:image/webp;base64,${readFileSync(beestLogoPath).toString('base64')}`
        : '';
      let html = readFileSync(templatePath, 'utf8')
        .replaceAll('{{NAME}}', name)
        .replaceAll('{{AWARD}}', displayAward)
        .replaceAll('{{HOURS}}', `${pipes}hrs`)
        .replaceAll('{{CERTNO}}', number)
        .replaceAll('{{BACKGROUND}}', background)
        .replaceAll('{{GEAR_ICON}}', gearIcon)
        .replaceAll('{{HACK_CLUB_FLAG}}', hackClubFlag)
        .replaceAll('{{BEEST_LOGO}}', beestLogo)
        .replaceAll('{{STONE_BREAKER_FONT}}', stoneBreakerFont)
        .replaceAll('{{RECOGNITION_LOGOS}}', recognitionLogos)
        .replaceAll('{{VERIFY_QR}}', verificationQr);

      return html;
    }

    const bodyCopyText = `This certificate recognizes <strong>${name}</strong>'s fulfilled Beest by Hack Club shop order. <strong>${name}</strong> is hereby awarded <strong>${displayAward}</strong>, purchased for <strong>${pipes} Pipes</strong>.`;

    return `<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"><meta name="color-scheme" content="light only"><title>Beest Certificate — ${name}</title>
<style>
@font-face{font-family:'Stone Breaker';src:url('/fonts/Stone%20Breaker.woff2') format('woff2');font-weight:700 900;font-style:normal;font-display:swap}
*{margin:0;padding:0;box-sizing:border-box}:root{--red:#ef3340;--red-dark:#d61f31;--ink:#111114;--paper:#fcfbf8}
body{min-height:100vh;display:flex;align-items:center;justify-content:center;padding:18px;background:linear-gradient(135deg,#f7efe6 0%,#fcfbf8 55%,#f2ede6 100%);color:var(--ink);font-family:Inter,system-ui,-apple-system,'Segoe UI',Roboto,'Helvetica Neue',Arial,sans-serif}
.certificate{position:relative;width:min(1050px,100%);aspect-ratio:1.414/1;overflow:hidden;border-radius:18px;background:linear-gradient(180deg,#fff 0%,var(--paper) 100%);box-shadow:0 28px 60px rgba(0,0,0,.22);border:1px solid rgba(17,17,20,.08)}
.brand{top:26px;left:30px;line-height:.95;z-index:1;position:absolute}.flag{width:124px;display:block}.beest{display:block;font-size:44px;font-weight:900;color:var(--ink);text-transform:lowercase}
.main{position:relative;z-index:1;width:100%;height:100%;display:flex;flex-direction:column;align-items:center;text-align:center;padding:78px 40px 72px}.eyebrow{color:rgba(17,17,20,.56);letter-spacing:.32em;font-size:11px;text-transform:uppercase}.title{margin-top:6px;font-family:'Stone Breaker',Impact,'Arial Narrow',Arial,sans-serif;font-size:clamp(54px,7.2vw,80px);line-height:.92;color:var(--ink);text-transform:uppercase}.recipient{margin-top:10px;font-family:'Brush Script MT',cursive;font-size:clamp(50px,7.4vw,82px);color:var(--red)}.body-copy{max-width:760px;margin-top:12px;font-size:clamp(15px,1.65vw,19px);color:rgba(17,17,20,.9);font-family:Inter,system-ui,-apple-system,'Segoe UI',Roboto,'Helvetica Neue',Arial,sans-serif}
.footer-signatures{display:flex;justify-content:center;gap:82px;margin-top:24px}.signature-line{width:150px;height:34px;margin:0 auto 4px;border-bottom:1px solid rgba(239,51,64,.55)}.certificate-no{position:absolute;left:28px;bottom:72px;padding:8px 10px;border-radius:14px;border:1px dashed rgba(239,51,64,.45);background:rgba(255,255,255,.86)}.verification-qr{position:absolute;right:28px;bottom:24px;width:116px;padding:8px;border:2px solid var(--red);border-radius:12px;background:rgba(255,255,255,.94);box-shadow:4px 4px 0 rgba(120,168,202,.45);text-align:center}.verification-qr img{display:block;width:100%;height:auto;image-rendering:pixelated}.verification-qr span{display:block;margin-top:4px;color:rgba(17,17,20,.72);font-size:8px;font-weight:800;letter-spacing:.1em;text-transform:uppercase}
@media print{body{padding:0;background:#fff}.certificate{width:100vw;max-width:none;border-radius:0;box-shadow:none}}
</style></head><body><div class="certificate"><div class="brand"><img class="flag" src="https://camo.githubusercontent.com/952e19cabf08f8b6b181def3e9c7476d3b50ee6668f0af1e93931d8f4082ce0f/68747470733a2f2f6173736574732e6861636b636f6d2f666c61672d7374616e64616c6f6e652e737667" alt="Hack Club flag"><span class="beest">beest</span></div><div class="main"><div class="eyebrow">Hack Club Recognition</div><div class="title">Certificate</div><div class="intro">This certificate is proudly presented to</div><div class="recipient">${name}</div><div class="body-copy">${bodyCopyText}</div><div class="footer-signatures"><div class="signature"><div class="signature-line"></div><div class="signature-name">Euan Ripper</div><div class="signature-role"><strong>Euan Ripper</strong><br>Organizer<br>YSWS</div></div><div class="signature"><div class="signature-line"></div><div class="signature-name">Zach Latta</div><div class="signature-role"><strong>Zach Latta</strong><br>CEO<br>Hack Club</div></div></div></div><div class="certificate-no"><div class="label">Certificate No.</div><div class="number">${number}</div></div><aside class="verification-qr"><img src="${verificationQr}" alt="Scan to verify certificate ${number}"><span>Scan to verify</span></aside></div></body></html>`;
  }

  /** Create a stable public URL that opens the verifier for this certificate. */
  private getVerificationUrl(certificateNumber: string): string {
    try {
      const url = new URL(
        '/verify',
        process.env.FRONTEND_URL ?? 'https://beest.hackclub.com',
      );
      url.searchParams.set('certificate', certificateNumber);
      return url.toString();
    } catch {
      return `https://beest.hackclub.com/verify?certificate=${encodeURIComponent(certificateNumber)}`;
    }
  }

  private getBrowserExecutablePath(): string | undefined {
      if (process.env.PUPPETEER_EXECUTABLE_PATH) {
        return process.env.PUPPETEER_EXECUTABLE_PATH;
      }

      const candidates = [
        process.env.LOCALAPPDATA &&
          resolve(process.env.LOCALAPPDATA, 'Google', 'Chrome', 'Application', 'chrome.exe'),
        process.env.PROGRAMFILES &&
          resolve(process.env.PROGRAMFILES, 'Google', 'Chrome', 'Application', 'chrome.exe'),
        process.env['PROGRAMFILES(X86)'] &&
          resolve(
            process.env['PROGRAMFILES(X86)'],
            'Google',
            'Chrome',
            'Application',
            'chrome.exe',
          ),
      ];

      return candidates.find((candidate): candidate is string =>
        Boolean(candidate && existsSync(candidate)),
      );
  }

  private escapeHtml(value: string): string {
    return value.replace(
      /[&<>"']/g,
      (character) =>
        ({
          '&': '&amp;',
          '<': '&lt;',
          '>': '&gt;',
          '"': '&quot;',
          "'": '&#39;',
        })[character]!,
    );
  }

  /**
   * Get a certificate by ID
   */
  async getCertificateById(id: string): Promise<Certificate> {
    const certificate = await this.certificateRepo.findOne({ where: { id } });
    if (!certificate) {
      throw new NotFoundException('Certificate not found');
    }
    return certificate;
  }

  /**
   * Get all certificates for a user
   */
  async getCertificatesForUser(userId: string): Promise<Certificate[]> {
    await this.syncCertificatesForUser(userId);

    return this.certificateRepo.find({
      where: { userId },
      order: { createdAt: 'DESC' },
    });
  }

  /**
   * Get a certificate by order ID
   */
  async getCertificateByOrderId(orderId: string): Promise<Certificate | null> {
    return this.certificateRepo.findOne({ where: { orderId } });
  }

  /**
   * Get a certificate by its unique certificate number.
   */
  async getCertificateByNumber(
    certificateNumber: string,
  ): Promise<Certificate | null> {
    return this.certificateRepo.findOne({ where: { certificateNumber } });
  }
}
