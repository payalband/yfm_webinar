'use strict';

require('should');

const fs = require('fs');
const path = require('path');

const config = require('../app/src/config');
const HtmlInjector = require('../app/src/htmlInjector');

describe('OG Preview Branding', () => {
    const viewFiles = [
        path.join(__dirname, '..', 'public', 'views', 'waitingRoom.html'),
        path.join(__dirname, '..', 'public', 'views', 'client.html'),
        path.join(__dirname, '..', 'public', 'views', 'landing.html'),
        path.join(__dirname, '..', 'public', 'views', 'schedule.html'),
    ];

    it('uses YFM Webinar title and local YFM preview image in config', () => {
        config.brand.og.title.should.equal('YFM Webinar');
        config.brand.og.siteName.should.equal('YFM Webinar');
        config.brand.og.description.should.equal('');
        config.brand.og.url.should.equal('');
        config.brand.og.image.should.equal('/images/yfm-preview.png');
        JSON.stringify(config.brand.og).toLowerCase().should.not.containEql('mirotalk');

        const previewFile = path.join(__dirname, '..', 'public', 'images', 'yfm-preview.png');
        fs.existsSync(previewFile).should.be.true();
        const header = fs.readFileSync(previewFile).subarray(0, 8);
        header.equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])).should.be.true();
    });

    it('injects YFM OG metadata without MiroTalk image, description, or og:url redirect', () => {
        const injector = new HtmlInjector(viewFiles, config.brand);
        try {
            const mockReq = {
                secure: false,
                headers: {
                    host: 'yfm-webinar.onrender.com',
                    'x-forwarded-proto': 'https',
                },
            };

            for (const viewPath of viewFiles) {
                let html = '';
                const mockRes = {
                    req: mockReq,
                    headersSent: false,
                    send: (body) => {
                        html = body;
                    },
                    status: () => mockRes,
                };
                injector.injectHtml(viewPath, mockRes);

                html.should.containEql('<meta property="og:title" content="YFM Webinar" />');
                html.should.containEql('<meta property="og:site_name" content="YFM Webinar" />');
                html.should.containEql(
                    '<meta property="og:image" content="https://yfm-webinar.onrender.com/images/yfm-preview.png" />'
                );
                html.should.containEql('<meta property="og:image:width" content="1200" />');
                html.should.containEql('<meta property="og:image:height" content="630" />');

                html.should.not.match(/property=["']og:description["']/i);
                html.should.not.match(/name=["']description["']/i);
                html.should.not.match(/name=["']twitter:description["']/i);
                html.should.not.match(/property=["']og:url["']/i);
                html.should.not.containEql('p2p.mirotalk.com/images/preview.png');
            }
        } finally {
            injector.cleanup();
        }
    });
});
