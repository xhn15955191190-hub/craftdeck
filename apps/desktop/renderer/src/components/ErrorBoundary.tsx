import React, { Component, type ErrorInfo, type ReactNode } from 'react';
import { Button } from './UiPrimitives.js';

type State = { error: Error | null };

export class ErrorBoundary extends Component<{ children: ReactNode }, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    try {
      void window.craftdeckApi?.reportRendererCrash?.({
        name: error.name || 'Error',
        stack: error.stack || error.message,
        componentStack: info.componentStack || undefined,
        at: new Date().toISOString()
      });
    } catch {
      /* ignore */
    }
  }

  render() {
    if (!this.state.error) return this.props.children;
    return (
      <div className="cd-app">
        <main className="cd-sheet" style={{ gridColumn: '1 / -1', gridRow: '1 / -1', margin: 16 }}>
          <div className="cd-view" style={{ maxWidth: 560, margin: '64px auto' }}>
            <h1 className="cd-title">界面遇到意外错误</h1>
            <p className="cd-subline">
              错误日志已自动保存在本机 logs 目录，不会上传。可以重新加载界面继续使用。
            </p>
            <pre className="cd-log">{this.state.error.message || '未知错误'}</pre>
            <div className="cd-actions">
              <Button variant="primary" onClick={() => this.setState({ error: null })}>尝试恢复</Button>
              <Button onClick={() => window.location.reload()}>重新加载</Button>
            </div>
          </div>
        </main>
      </div>
    );
  }
}
