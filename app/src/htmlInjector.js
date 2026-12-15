const fs = require('fs');
const path = require('path');
const chokidar = require('chokidar');

const Logger = require('./logs');
const log = new Logger('HtmlInjector');

class HtmlInjector {
    constructor(filesPath, config) {
        this.filesPath = filesPath; // Array of file paths to cache
        this.cache = {}; // Object to store cached files
        this.config = config; // Configuration containing metadata (OG, title, etc.)
        this.injectData = this.getInjectData(); // Initialize dynamic injection data
        this.watcher = null; // File watcher instance

        this.preloadPages(filesPath); // Preload pages at startup
        this.watchFiles(filesPath); // Watch files for changes
        log.info('filesPath cached', this.filesPath);
    }

    // Function to get dynamic data for injection (e.g., OG data, title, etc.)
    getInjectData() {
        return {
            OG_TYPE: this.config?.og?.type || 'website',
            OG_SITE_NAME: this.config?.og?.siteName || 'YFM Webinar',
            OG_TITLE: this.config?.og?.title || 'YFM Webinar',
            OG_DESCRIPTION:
                typeof this.config?.og?.description === 'string' ? this.config.og.description : '',
            OG_IMAGE: this.config?.og?.image || '/images/yfm-preview.png',
            OG_URL: typeof this.config?.og?.url === 'string' ? this.config.og.url : '',
            // Add more data here as needed with fallbacks
        };
    }

    // Resolve request origin for relative OG assets
    resolveOrigin(req) {
        if (!req) return '';
        const forwardedProto = req.headers?.['x-forwarded-proto']
            ? String(req.headers['x-forwarded-proto']).split(',')[0].trim().toLowerCase()
            : null;
        const protocol =
            forwardedProto === 'https' || forwardedProto === 'http'
                ? forwardedProto
                : req.secure
                  ? 'https'
                  : 'http';
        const rawHost = req.headers?.host;
        if (rawHost && typeof rawHost === 'string') {
            const safeHost = rawHost.trim();
            if (/^[a-zA-Z0-9.-]+(?::\d+)?$/.test(safeHost)) {
                return `${protocol}://${safeHost}`;
            }
        }
        return '';
    }

    // Function to load a file into the cache
    loadFileToCache(filePath) {
        try {
            const resolvedPath = path.resolve(filePath);
            const content = fs.readFileSync(resolvedPath, 'utf-8');
            this.cache[filePath] = content; // Store the content in cache
            this.cache[resolvedPath] = content;
        } catch (err) {
            log.error(`Error reading file: ${filePath}`, err);
        }
    }

    // Function to preload pages into the cache
    preloadPages(filePaths) {
        filePaths.forEach((filePath) => this.loadFileToCache(filePath));
    }

    // Function to watch files for changes using chokidar
    watchFiles(filePaths) {
        if (this.watcher) {
            this.watcher.close(); // Close existing watcher if any
        }

        this.watcher = chokidar.watch(filePaths, {
            persistent: true,
            ignoreInitial: true, // Ignore initial 'add' events
        });

        this.watcher
            .on('change', (filePath) => {
                log.debug(`File changed: ${filePath}`);
                this.loadFileToCache(filePath);
                log.debug(`Reloaded file ${filePath} into cache`);
            })
            .on('error', (error) => {
                log.error(`Watcher error: ${error.message}`);
            });
    }

    // Function to inject dynamic data (e.g., OG, TITLE, etc.) into a given file
    injectHtml(filePath, res) {
        const resolvedPath = path.resolve(filePath);
        let cached = this.cache[filePath] || this.cache[resolvedPath];

        if (!cached) {
            this.loadFileToCache(filePath);
            cached = this.cache[filePath] || this.cache[resolvedPath];
        }

        // Check if HTML injection is enabled in the config
        if (!this.config?.htmlInjection) {
            return res.send(cached);
        }

        if (!cached) {
            log.error(`File not cached: ${filePath}`);
            if (!res.headersSent) {
                return res.status(500).send('Server Error');
            }
            return;
        }

        try {
            const data = { ...this.injectData };
            if (data.OG_IMAGE) {
                const normalizedImage = data.OG_IMAGE.startsWith('../images/')
                    ? data.OG_IMAGE.replace(/^\.\./, '')
                    : data.OG_IMAGE;
                if (normalizedImage.startsWith('/')) {
                    const origin = this.resolveOrigin(res?.req);
                    data.OG_IMAGE = origin ? `${origin}${normalizedImage}` : normalizedImage;
                } else {
                    data.OG_IMAGE = normalizedImage;
                }
            }

            // Replace placeholders with dynamic data (OG, TITLE, etc.)
            let modifiedHTML = cached.replace(/{{(OG_[A-Z_]+)}}/g, (_, key) => data[key] ?? '');

            if (!data.OG_DESCRIPTION) {
                modifiedHTML = modifiedHTML.replace(
                    /<meta\b[^>]*\b(?:property=["']og:description["']|name=["'](?:twitter:)?description["'])[^>]*\/?>\s*/gi,
                    ''
                );
            }

            if (!data.OG_URL) {
                modifiedHTML = modifiedHTML.replace(
                    /<meta\b[^>]*\bproperty=["']og:url["'][^>]*\/?>\s*/gi,
                    ''
                );
            }

            if (data.OG_IMAGE && !/property=["']og:image:width["']/i.test(modifiedHTML)) {
                modifiedHTML = modifiedHTML.replace(
                    /(<meta\b[^>]*\bproperty=["']og:image["'][^>]*\/?>)/i,
                    (match) =>
                        `${match}\n        <meta property="og:image:width" content="1200" />\n        <meta property="og:image:height" content="630" />`
                );
            }

            if (!res.headersSent) {
                res.send(modifiedHTML);
            }
        } catch (error) {
            log.error('Error injecting HTML data:', error);
            if (!res.headersSent) {
                res.status(500).send('Server Error');
            }
        }
    }

    // Cleanup watcher when the instance is no longer needed
    cleanup() {
        if (this.watcher) {
            this.watcher.close();
        }
    }
}

module.exports = HtmlInjector;
